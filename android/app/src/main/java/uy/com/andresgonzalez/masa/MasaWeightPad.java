package uy.com.andresgonzalez.masa;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.appcompat.app.AlertDialog;

final class MasaWeightPad {
    interface Result { boolean onWeight(double weight); void onCancel(); }
    private static final int BG=0xff15181d, KEY=0xff30343d, FG=0xfff2efe6, ACCENT=0xffc8ff46;
    private final Activity activity;
    private final Result callback;
    private String value="";
    private TextView display, error;
    private boolean resolved;
    private AlertDialog dialog;

    private MasaWeightPad(Activity activity, Result callback) { this.activity=activity; this.callback=callback; }
    static void show(Activity activity, Result callback) { new MasaWeightPad(activity,callback).open(); }
    private int dp(float n) { return Math.round(n*activity.getResources().getDisplayMetrics().density); }
    private GradientDrawable bg(int color, int radius) {
        GradientDrawable d=new GradientDrawable(); d.setColor(color); d.setCornerRadius(dp(radius)); return d;
    }
    private TextView text(String s, int size, int color) {
        TextView t=new TextView(activity); t.setText(s); t.setTextSize(size); t.setTextColor(color); t.setGravity(Gravity.CENTER); return t;
    }
    private void open() {
        LinearLayout panel=new LinearLayout(activity);
        panel.setOrientation(LinearLayout.VERTICAL); panel.setPadding(dp(18),dp(16),dp(18),dp(16));
        panel.setBackground(bg(BG,18));
        TextView title=text("Registrar peso",20,FG); title.setTypeface(null,Typeface.BOLD); panel.addView(title);
        display=text("— kg",38,ACCENT); display.setTypeface(Typeface.MONOSPACE,Typeface.BOLD);
        display.setContentDescription("Peso en kilogramos");
        panel.addView(display,new LinearLayout.LayoutParams(-1,dp(68)));
        error=text("",12,0xffff8c76); error.setMinHeight(dp(20)); panel.addView(error);
        String[][] rows={{"1","2","3"},{"4","5","6"},{"7","8","9"},{",","0","⌫"},{"Cancelar","OK"}};
        for(String[] keys:rows) {
            LinearLayout row=new LinearLayout(activity); row.setOrientation(LinearLayout.HORIZONTAL);
            for(String key:keys) {
                boolean ok=key.equals("OK"), cancel=key.equals("Cancelar");
                TextView button=text(key,ok||cancel?17:29,ok?BG:FG);
                button.setTypeface(null,Typeface.BOLD); button.setBackground(bg(ok?ACCENT:KEY,12));
                button.setClickable(true); button.setFocusable(true);
                if(key.equals("⌫")) button.setContentDescription("Borrar último dígito");
                LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(0,dp(ok||cancel?48:62),1);
                lp.setMargins(dp(4),dp(4),dp(4),dp(4)); row.addView(button,lp);
                button.setOnClickListener(v->press(key));
                if(key.equals("⌫")) button.setOnLongClickListener(v->{value=""; update(); return true;});
            }
            panel.addView(row);
        }
        dialog=new AlertDialog.Builder(activity).setView(panel).create();
        dialog.setOnDismissListener(d->{if(!resolved){resolved=true;callback.onCancel();}});
        dialog.show();
        if(dialog.getWindow()!=null) {
            dialog.getWindow().setBackgroundDrawableResource(android.R.color.transparent);
            dialog.getWindow().setLayout(Math.min(dp(350),activity.getResources().getDisplayMetrics().widthPixels-dp(24)),-2);
        }
    }
    private void update(){display.setText(value.isEmpty()?"— kg":value+" kg");error.setText("");}
    private void press(String key) {
        if(key.equals("Cancelar")){dialog.dismiss();return;}
        if(key.equals("OK")){
            double w;
            try{w=Double.parseDouble(value.replace(',','.'));}catch(Exception e){w=Double.NaN;}
            if(!Double.isFinite(w)||w<20||w>400){error.setText("Ingresá un peso entre 20 y 400 kg.");return;}
            if(callback.onWeight(w)){resolved=true;dialog.dismiss();}else error.setText("No se pudo guardar. Intentá de nuevo.");
            return;
        }
        if(key.equals("⌫")){if(!value.isEmpty())value=value.substring(0,value.length()-1);update();return;}
        if(key.equals(",")){
            if(!value.contains(","))value=value.isEmpty()?"0,":value+",";
        }else if(value.length()<6 && (!value.contains(",")||value.length()-value.indexOf(',')<=2)){
            value=value.equals("0")?key:value+key;
        }
        update();
    }
}
