package uy.com.andresgonzalez.masa;

import android.os.Bundle;
import android.widget.Toast;
import androidx.appcompat.app.AppCompatActivity;

// A transparent, separate task: the launcher stays visible behind the keypad.
public class MasaWeightEntryActivity extends AppCompatActivity {
    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        final String account=MasaWeightQueue.activeUser(this);
        if(account.isEmpty()){
            Toast.makeText(this,"Abrí MASA e iniciá sesión para habilitar el widget.",Toast.LENGTH_LONG).show();
            finish(); return;
        }
        MasaWeightPad.show(this,new MasaWeightPad.Result(){
            @Override public boolean onWeight(double weight){
                String date=MasaWeightWidget.operationalDate();
                try{
                    MasaWeightQueue.save(MasaWeightEntryActivity.this,account,date,weight);
                    MasaWeightWidget.refreshAll(MasaWeightEntryActivity.this);
                    MasaWeightReminder.onWeightStatus(MasaWeightEntryActivity.this,true,true,date);
                    MasaWeightWidgetPlugin.notifyPendingWeight();
                    Toast.makeText(MasaWeightEntryActivity.this,"Peso guardado · sincronización pendiente",Toast.LENGTH_SHORT).show();
                    finish();
                    return true;
                }catch(Exception e){return false;}
            }
            @Override public void onCancel(){finish();}
        });
    }
}
