package uy.com.andresgonzalez.masa;

import android.Manifest;
import java.lang.ref.WeakReference;
import org.json.JSONArray;
import com.getcapacitor.JSArray;
import android.appwidget.AppWidgetManager;
import android.content.Context;
import android.view.inputmethod.InputMethodManager;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import android.content.ComponentName;
import android.os.Build;
import android.text.InputType;
import android.view.WindowManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import androidx.appcompat.app.AlertDialog;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "MasaWeightWidget", permissions = {
    @Permission(alias = "notifications", strings = {Manifest.permission.POST_NOTIFICATIONS})
})
public class MasaWeightWidgetPlugin extends Plugin {
    private static WeakReference<MasaWeightWidgetPlugin> instance = new WeakReference<>(null);

    @Override public void load() { instance = new WeakReference<>(this); }

    static void notifyPendingWeight() {
        MasaWeightWidgetPlugin plugin = instance.get();
        if (plugin != null && plugin.getActivity() != null) {
            plugin.getActivity().runOnUiThread(() -> plugin.notifyListeners("pendingWeight", new JSObject()));
        }
    }

    private boolean matchesAccount(String account) {
        if (account == null || account.isEmpty()) return false;
        return account.equals(getContext().getSharedPreferences(MasaWeightWidget.PREFS, Context.MODE_PRIVATE)
            .getString("accountId", ""));
    }

    @PluginMethod
    public void getPendingWeights(PluginCall call) {
        String account = call.getString("accountId");
        if (!matchesAccount(account)) { call.reject("Cuenta no disponible"); return; }
        try {
            JSONArray rows = MasaWeightQueue.pending(getContext(), account);
            JSObject result = new JSObject();
            result.put("rows", new JSArray(rows.toString()));
            call.resolve(result);
        } catch (Exception e) { call.reject("No se pudieron leer los pesajes pendientes"); }
    }

    @PluginMethod
    public void acknowledgeWeights(PluginCall call) {
        String account = call.getString("accountId");
        if (!matchesAccount(account)) { call.reject("Cuenta no disponible"); return; }
        try {
            JSONArray ids = call.getArray("ids");
            if (ids != null) MasaWeightQueue.acknowledge(getContext(), account, ids);
            MasaWeightWidget.refreshAll(getContext());
            call.resolve();
        } catch (Exception e) { call.reject("No se pudo confirmar el guardado local"); }
    }
    @PluginMethod
    public void setStatus(PluginCall call) {
        MasaWeightWidget.setStatus(getContext(), Boolean.TRUE.equals(call.getBoolean("ready")), call.getString("loggedDate"), call.getString("accountId"));
        call.resolve();
    }

    @PluginMethod
    public void pin(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            JSObject result = new JSObject();
            boolean requested = false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                AppWidgetManager manager = AppWidgetManager.getInstance(getContext());
                if (manager.isRequestPinAppWidgetSupported()) {
                    requested = manager.requestPinAppWidget(new ComponentName(getContext(), MasaWeightWidget.class), null, null);
                }
            }
            result.put("requested", requested);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void consumeRequest(PluginCall call) {
        JSObject result = new JSObject();
        result.put("requested", getActivity() instanceof MainActivity
            && ((MainActivity) getActivity()).consumeWeightWidgetRequest());
        call.resolve(result);
    }

    @PluginMethod
    public void promptWeight(PluginCall call) {
        getActivity().runOnUiThread(() -> MasaWeightPad.show(getActivity(), new MasaWeightPad.Result() {
            @Override public boolean onWeight(double weight) {
                JSObject result = new JSObject();
                result.put("weight", weight);
                call.resolve(result);
                return true;
            }
            @Override public void onCancel() { cancel(call); }
        }));
    }

    @PluginMethod
    public void showWeightKeyboard(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            View web = getBridge().getWebView();
            InputMethodManager imm = (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
            if (web.hasFocus() && imm != null) imm.showSoftInput(web, InputMethodManager.SHOW_IMPLICIT);
            call.resolve();
        });
    }

    @PluginMethod
    public void getReminder(PluginCall call) {
        resolveReminder(call);
    }

    @PluginMethod
    public void setReminder(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled"));
        if (!enabled) {
            MasaWeightReminder.setEnabled(getContext(), false);
            resolveReminder(call);
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "reminderPermission");
            return;
        }
        enableReminder(call);
    }

    @PermissionCallback
    private void reminderPermission(PluginCall call) {
        if (getPermissionState("notifications") == PermissionState.GRANTED) enableReminder(call);
        else resolveReminder(call);
    }

    private void enableReminder(PluginCall call) {
        MasaWeightReminder.createChannel(getContext());
        MasaWeightReminder.setEnabled(getContext(), MasaWeightReminder.canNotify(getContext()));
        resolveReminder(call);
    }

    private void resolveReminder(PluginCall call) {
        JSObject result = new JSObject();
        result.put("enabled", MasaWeightReminder.isEnabled(getContext()));
        result.put("allowed", MasaWeightReminder.canNotify(getContext()));
        call.resolve(result);
    }

    private void cancel(PluginCall call) {
        JSObject result = new JSObject();
        result.put("cancelled", true);
        call.resolve(result);
    }

    @PluginMethod
    public void returnHome(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            call.resolve();
            getActivity().moveTaskToBack(true);
        });
    }
}
