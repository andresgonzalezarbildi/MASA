package uy.com.andresgonzalez.masa;

import android.Manifest;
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
    @PluginMethod
    public void setStatus(PluginCall call) {
        MasaWeightWidget.setStatus(getContext(), Boolean.TRUE.equals(call.getBoolean("ready")), call.getString("loggedDate"));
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
        getActivity().runOnUiThread(() -> {
            EditText input = new EditText(getActivity());
            input.setSingleLine(true);
            input.setInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL);
            input.setHint("Peso en kg");
            input.setImeOptions(EditorInfo.IME_ACTION_DONE);
            input.setSelectAllOnFocus(true);
            int pad = Math.round(24 * getContext().getResources().getDisplayMetrics().density);
            FrameLayout container = new FrameLayout(getActivity());
            container.setPadding(pad, 0, pad, 0);
            container.addView(input, new FrameLayout.LayoutParams(-1, -2));
            AlertDialog dialog = new AlertDialog.Builder(getActivity())
                .setTitle("Registrar peso de hoy")
                .setMessage("Ingresá tu peso en kilogramos.")
                .setView(container)
                .setNegativeButton("Cancelar", (d, w) -> cancel(call))
                .setPositiveButton("OK", null)
                .create();
            dialog.setOnCancelListener(d -> cancel(call));
            dialog.setOnShowListener(d -> {
                dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
                    double value;
                    try { value = Double.parseDouble(input.getText().toString().trim().replace(',', '.')); }
                    catch (NumberFormatException error) { value = Double.NaN; }
                    if (!Double.isFinite(value) || value < 20 || value > 400) {
                        input.setError("Ingresá un peso entre 20 y 400 kg.");
                        return;
                    }
                    JSObject result = new JSObject();
                    result.put("weight", value);
                    call.resolve(result);
                    dialog.dismiss();
                });
                input.setOnEditorActionListener((view, actionId, event) -> {
                    if (actionId != EditorInfo.IME_ACTION_DONE) return false;
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
                    return true;
                });
                input.requestFocus();
                input.postDelayed(() -> {
                    if (!dialog.isShowing()) return;
                    InputMethodManager imm = (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
                    if (imm != null) imm.showSoftInput(input, InputMethodManager.SHOW_IMPLICIT);
                }, 150);
            });
            if (dialog.getWindow() != null) dialog.getWindow().setSoftInputMode(
                WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
            dialog.show();
        });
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
