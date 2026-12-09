package uy.com.andresgonzalez.masa;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.AtomicFile;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

// Private, durable outbox. Account IDs come only from the authenticated web bridge.
final class MasaWeightQueue {
    private static AtomicFile file(Context context) {
        return new AtomicFile(new File(context.getNoBackupFilesDir(), "masa-weight-outbox.json"));
    }

    static String activeUser(Context context) {
        SharedPreferences p = context.getSharedPreferences(MasaWeightWidget.PREFS, Context.MODE_PRIVATE);
        return p.getBoolean("ready", false) ? p.getString("accountId", "") : "";
    }

    private static JSONObject read(Context context) throws Exception {
        AtomicFile f = file(context);
        if (!f.getBaseFile().exists() && !new File(f.getBaseFile().getPath()+".bak").exists()) return new JSONObject();
        return new JSONObject(new String(f.readFully(), StandardCharsets.UTF_8));
    }

    private static void write(Context context, JSONObject data) throws Exception {
        AtomicFile f = file(context);
        FileOutputStream stream = null;
        try {
            stream = f.startWrite();
            stream.write(data.toString().getBytes(StandardCharsets.UTF_8));
            f.finishWrite(stream);
        } catch (Exception e) {
            if (stream != null) f.failWrite(stream);
            throw e;
        }
    }

    static synchronized JSONArray pending(Context context, String user) throws Exception {
        if (user == null || user.isEmpty()) return new JSONArray();
        JSONArray rows = read(context).optJSONArray(user);
        return rows == null ? new JSONArray() : rows;
    }

    static synchronized boolean hasDate(Context context, String user, String date) {
        try {
            JSONArray rows = pending(context, user);
            for (int i=0; i<rows.length(); i++) if (date.equals(rows.getJSONObject(i).optString("date"))) return true;
        } catch (Exception ignored) {}
        return false;
    }

    static synchronized void save(Context context, String user, String date, double weight) throws Exception {
        if (user.isEmpty() || !user.equals(activeUser(context))) throw new IllegalStateException("Cuenta no disponible");
        if (!Double.isFinite(weight) || weight < 20 || weight > 400) throw new IllegalArgumentException("Peso inválido");
        JSONObject all = read(context);
        JSONArray rows = all.optJSONArray(user);
        JSONArray next = new JSONArray();
        if (rows != null) for (int i=0; i<rows.length(); i++) {
            JSONObject row = rows.getJSONObject(i);
            if (!date.equals(row.optString("date"))) next.put(row);
        }
        next.put(new JSONObject().put("id", UUID.randomUUID().toString()).put("date",date).put("weight",weight));
        all.put(user,next);
        write(context,all);
    }

    static synchronized void acknowledge(Context context, String user, JSONArray ids) throws Exception {
        if (user == null || user.isEmpty()) return;
        JSONObject all = read(context);
        JSONArray rows = all.optJSONArray(user);
        if (rows == null) return;
        JSONArray keep = new JSONArray();
        for (int i=0; i<rows.length(); i++) {
            JSONObject row=rows.getJSONObject(i);
            boolean found=false;
            for(int j=0;j<ids.length();j++) if(row.optString("id").equals(ids.optString(j))) found=true;
            if(!found) keep.put(row);
        }
        if(keep.length()==0) all.remove(user); else all.put(user,keep);
        write(context,all);
    }
}
