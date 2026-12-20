package st.tk.magi;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.provider.CalendarContract;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** 回答から取り出した予定を、端末のカレンダーアプリの登録画面に渡す。権限は使わず、登録するかは利用者が登録画面で決める。 */
@CapacitorPlugin(name = "MagiCalendar")
public class MagiCalendarPlugin extends Plugin {
    @PluginMethod public void insert(PluginCall call) {
        String title = call.getString("title", ""), description = call.getString("description", "");
        Long begin = call.getLong("begin"), end = call.getLong("end");
        boolean allDay = Boolean.TRUE.equals(call.getBoolean("allDay", false));
        if (title == null || title.trim().isEmpty() || title.length() > 200 || description != null && description.length() > 1000
            || begin == null || end == null || end <= begin) { call.reject("invalid_event"); return; }
        Intent intent = new Intent(Intent.ACTION_INSERT).setData(CalendarContract.Events.CONTENT_URI)
            .putExtra(CalendarContract.Events.TITLE, title.trim())
            .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, begin.longValue())
            .putExtra(CalendarContract.EXTRA_EVENT_END_TIME, end.longValue())
            .putExtra(CalendarContract.EXTRA_EVENT_ALL_DAY, allDay);
        if (description != null && !description.trim().isEmpty()) intent.putExtra(CalendarContract.Events.DESCRIPTION, description.trim());
        try { getActivity().startActivity(intent); call.resolve(); }
        catch (ActivityNotFoundException error) { call.reject("no_calendar_app"); }
    }
}
