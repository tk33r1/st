"""公式の価格・為替だけから MAGI の換算表を作る。どれかが読めなければ出力しない。"""
import argparse
from datetime import date, datetime, timezone
from decimal import Decimal
from html.parser import HTMLParser
import json
from pathlib import Path
import re
from urllib.request import Request, urlopen
from xml.etree import ElementTree


ROOT = Path(__file__).resolve().parents[2]
MONEY = r'\$([\d,]+(?:\.\d+)?)'
SOURCES = {
    'tools': 'https://developers.openai.com/api/docs/pricing.md',
    'anthropic': 'https://platform.claude.com/docs/en/about-claude/pricing.md',
    'deepseek': 'https://api-docs.deepseek.com/quick_start/pricing/',
    'typesafe': 'https://typesafe.ai/pricing',
    'fx': 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml',
}


def number(value):
    return float(value.replace(',', ''))


def amounts(text):
    return [number(value) for value in re.findall(MONEY, text)]


def required(pattern, text, label):
    match = re.search(pattern, text, re.I | re.M)
    if not match:
        raise ValueError(f'{label}: 公式の記載を確認できません')
    return match


def rates(input_price, cached, write, output, search=0, write_hour=0):
    return dict(input=input_price, cached=cached, write=write, writeHour=write_hour, output=output, search=search)


class PricingHTML(HTMLParser):
    def __init__(self, source):
        super().__init__()
        self.rows, self.words = [], []
        self.row = self.cell = None
        self.skip = 0
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'):
            self.skip += 1
        if tag == 'tr':
            self.row = []
        if tag in ('td', 'th') and self.row is not None:
            self.cell = []

    def handle_data(self, text):
        if not self.skip and text.strip():
            self.words.append(text.strip())
            if self.cell is not None:
                self.cell.append(text.strip())

    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self.skip -= 1
        if tag in ('td', 'th') and self.cell is not None:
            self.row.append(' '.join(self.cell))
            self.cell = None
        if tag == 'tr' and self.row is not None:
            self.rows.append(self.row)
            self.row = None


def openai_prices(model, docs, tools):
    required(r'^Model ID: `' + re.escape(model) + r'`$', docs, model)
    def metric(name):
        return number(required(r'^\| ' + name + r' \| ' + MONEY + r' \| 1M tokens \|', docs, name)[1])
    search = number(required(r'^\| Web search \| Web search \(incl\. images\) \| ' + MONEY + r' / 1k calls', tools, 'OpenAI Web検索')[1]) / 1000
    result = dict(id=model, standard=rates(metric('Input'), metric('Cached input'), metric('Cache writes'), metric('Output'), search))
    if re.search(r'more than [\d,.]+K input tokens are priced at', docs):
        above = required(r'more than ([\d,.]+)K input tokens are priced at', docs, 'OpenAI長文の境界')[1]
        row = required(r'^\|\s*' + re.escape(model) + r'\s+\|[^\n]+', tools, 'OpenAI長文の価格')[0]
        short_input, short_output, short_cached, short_write, _, input_price, output, cached, write, _ = amounts(row)
        if [short_input, short_output, short_cached, short_write] != [metric('Input'), metric('Output'), metric('Cached input'), metric('Cache writes')]:
            raise ValueError('OpenAI: 標準価格の表がモデルの記載と一致しません')
        result['long'] = dict(above=round(number(above) * 1000), **rates(input_price, cached, write, output, search))
    return result


def anthropic_prices(config, docs):
    name = re.escape(config['display_name'])
    table = docs.split('## Model pricing\n', 1)[1].split('\n## ', 1)[0]
    rows = re.findall(r'^\|\s*' + name + r'\s*(\(for prompts (?:up to|over) [\d,]+ tokens\))?\s*\|([^\n]+)', table, re.M)
    search = number(required(r'web search costs \*\*' + MONEY + r' USD per 1,000 searches', docs, 'Anthropic Web検索')[1]) / 1000
    result = {'id': config['id']}
    for label, row in rows:
        input_price, write, hour, cached, output = amounts(row)
        prices = rates(input_price, cached, write, output, search, hour)
        if 'over' in label:
            result['long'] = dict(above=int(re.search(r'[\d,]+', label)[0].replace(',', '')), **prices)
        else:
            result['standard'] = prices
    if 'standard' not in result:
        raise ValueError('Anthropic: モデル価格を確認できません')
    return result


def deepseek_prices(model, docs):
    rows = PricingHTML(docs).rows
    models = next(row[1:] for row in rows if row and row[0] == 'MODEL')
    column = next(i for i, name in enumerate(models) if name.split()[0] == model)
    cells = {}
    metric = None
    for row in rows:
        label = next((cell for cell in row if cell.startswith('1M ')), None)
        if label:
            metric = label
        if metric and ('PEAK' in row or 'OFF-PEAK' in row):
            tier = 'PEAK' if 'PEAK' in row else 'OFF-PEAK'
            cells[tier, metric] = amounts(row[row.index(tier) + 1 + column])[0]
    def tier(name):
        return rates(cells[name, '1M INPUT TOKENS (CACHE MISS)'], cells[name, '1M INPUT TOKENS (CACHE HIT)'], 0, cells[name, '1M OUTPUT TOKENS'])
    return dict(id=model, standard=tier('OFF-PEAK'), peak=tier('PEAK'))


def typesafe_prices(model, docs, today):
    text = ' '.join(PricingHTML(docs).words)
    standard = number(required(r'Jev costs ' + MONEY + r' per million input tokens', text, 'Jevの入力価格')[1])
    required(r'Output tokens are free', text, 'Jevの出力価格')
    result = dict(id=model, standard=rates(standard, 0, 0, 0))
    promo = re.search(r'(\d+)% off input tokens\s+' + re.escape(model) + r' only, through (\w{3} \d{1,2}, \d{4}) \(UTC\)', text)
    if promo:
        through = datetime.strptime(promo[2], '%b %d, %Y').date()
        if today <= through:
            result['promotion'] = dict(input=round(standard * (100 - int(promo[1])) / 100, 8), through=through.isoformat())
    return result


def forex(xml, today):
    root = ElementTree.fromstring(xml)
    daily = next(node for node in root.iter() if 'time' in node.attrib)
    day = date.fromisoformat(daily.attrib['time'])
    if not 0 <= (today - day).days <= 7:
        raise ValueError(f'ECB: 為替の基準日が範囲外です ({day})')
    values = {item.attrib['currency']: Decimal(item.attrib['rate']) for item in daily}
    return day.isoformat(), float(round(values['JPY'] / values['USD'], 6))


def collect(load, config, today):
    fx_date, yen = forex(load('fx', SOURCES['fx']), today)
    openai = config['openai']['luna']['id']
    models = {
        'openai': openai_prices(openai, load('openai', f'https://developers.openai.com/api/docs/models/{openai}.md'), load('tools', SOURCES['tools'])),
        'anthropic': anthropic_prices(config['anthropic']['haiku'], load('anthropic', SOURCES['anthropic'])),
        'deepseek': deepseek_prices(config['deepseek']['flash']['id'], load('deepseek', SOURCES['deepseek'])),
        'typesafe': typesafe_prices(config['typesafe']['jev']['id'], load('typesafe', SOURCES['typesafe']), today),
    }
    if not 10 <= yen <= 1000 or any(not 0 < row['standard']['input'] <= 250 for row in models.values()):
        raise ValueError('価格または為替が範囲外です')
    return dict(schema=1, checked=today.isoformat(), fxDate=fx_date, jpyPerUsd=yen, models=models)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sources', type=Path, help='保存済み公式文書で解析を確認（通信なし）')
    parser.add_argument('--if-models-changed', action='store_true', help='課金対象モデルの切り替えに限って価格表も更新する')
    args = parser.parse_args()
    def load(name, url):
        if args.sources:
            return (args.sources / f'{name}.txt').read_text(encoding='utf-8-sig')
        request = Request(url, headers={'User-Agent': 'tk.st MAGI weekly pricing check'})
        with urlopen(request, timeout=20) as response:
            value = response.read(2 * 1024 * 1024)
        if len(value) == 2 * 1024 * 1024:
            raise ValueError(f'{name}: 公式文書が大きすぎます')
        return value.decode('utf-8-sig')
    target = ROOT / 'data/magi-usage-pricing.json'
    previous = json.loads(target.read_text(encoding='utf-8')) if target.exists() else None
    config = json.loads((ROOT / 'config/ai-models.json').read_text(encoding='utf-8'))
    channels = dict(openai='luna', anthropic='haiku', deepseek='flash', typesafe='jev')
    if args.if_models_changed and previous and all(previous['models'][p]['id'] == config[p][channel]['id'] for p, channel in channels.items()):
        return
    result = collect(load, config, datetime.now(timezone.utc).date())
    if previous and result['fxDate'] < previous['fxDate']:
        raise ValueError('為替の基準日が既存の価格表より古いため更新を中止します')
    target.write_text(json.dumps(result, indent=2, ensure_ascii=False) + '\n', encoding='utf-8', newline='\n')
    print(f"1 USD = {result['jpyPerUsd']} JPY ({result['fxDate']} ECB)")
    print(', '.join(row['id'] for row in result['models'].values()))


if __name__ == '__main__':
    main()
