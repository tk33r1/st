// 同じ指摘では通知を重ねず、変化があったときだけIssueを更新する。
module.exports = async ({ github, context, core }) => {
  const fs = require('node:fs');
  const { createHash } = require('node:crypto');
  const { pathToFileURL } = require('node:url');
  const { markdown } = await import(pathToFileURL(require('node:path').join(__dirname, 'dependency-watch.mjs')).href);
  const marker = '<!-- tk-st-dependency-watch -->';
  const report = fs.existsSync(process.env.DEPENDENCY_REPORT)
    ? JSON.parse(fs.readFileSync(process.env.DEPENDENCY_REPORT, 'utf8'))
    : { findings: [], checked: [], errors: ['点検の結果のファイルがありません。Actions のログを確認してください。'] };
  const title = '外部の部品の安全点検';
  // 指紋は指摘と検査エラーだけで作る（照合した件数などが変わっただけでは通知しない）。
  const digest = createHash('sha256').update(JSON.stringify({ findings: report.findings, errors: report.errors })).digest('hex');
  const fingerprint = `<!-- fingerprint:${digest} -->`;
  const issues = await github.paginate(github.rest.issues.listForRepo, { ...context.repo, state: 'open', per_page: 100 });
  const issue = issues.find(i => !i.pull_request && i.user?.login === 'github-actions[bot]' && i.body?.includes(marker));
  const actionable = report.findings.length || report.errors.length;
  if (!actionable) {
    if (issue) {
      await github.rest.issues.createComment({ ...context.repo, issue_number: issue.number, body: '今回の点検はすべて完了し、対応が必要なものと点検の失敗はなくなりました。' });
      await github.rest.issues.update({ ...context.repo, issue_number: issue.number, state: 'closed', state_reason: 'completed' });
    }
    return;
  }
  const run = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
  // GitHubのIssue本文の上限内に収め、全件はartifactに残す。
  const text = markdown(report).slice(0, 55000);
  // 文面の指紋。指摘が同じでも文面（言い回し）を直したときは、通知せずに本文と題名だけ差し替える。
  const wording = `<!-- text:${createHash('sha256').update(text).digest('hex')} -->`;
  const body = `${marker}\n${fingerprint}\n${wording}\n${text}\n\n[実行の記録（全件の結果ファイルもここ）](${run})`;
  if (issue?.body?.includes(fingerprint)) {
    if (issue.body.includes(wording) && issue.title === title) {
      core.info('指摘に変化なし。通知を省略しました。');
    } else {
      await github.rest.issues.update({ ...context.repo, issue_number: issue.number, title, body });
      core.info('指摘に変化なし。文面だけ差し替えました（通知なし）。');
    }
    return;
  }
  if (issue) {
    await github.rest.issues.update({ ...context.repo, issue_number: issue.number, title, body });
    await github.rest.issues.createComment({ ...context.repo, issue_number: issue.number, body: `点検の結果が変わったので、本文を更新しました。\n\n[実行の記録](${run})\n${fingerprint}` });
  } else {
    await github.rest.issues.create({ ...context.repo, title, body });
  }
};
