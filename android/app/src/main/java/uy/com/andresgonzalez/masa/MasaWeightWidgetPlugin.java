package uy.com.andresgonzalez.masa;

import android.appwidget.AppWidgetManager;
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

@CapacitorPlugin(name = "MasaWeightWidget")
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
                input.requestFocus();
                if (dialog.getWindow() != null) dialog.getWindow().setSoftInputMode(
                    WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
            });
            dialog.show();
        });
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
