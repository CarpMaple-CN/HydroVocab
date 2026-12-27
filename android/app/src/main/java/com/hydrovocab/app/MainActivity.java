package com.hydrovocab.app;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

/** Capacitor owns the WebView, plugin discovery and lifecycle dispatch. */
public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(SecureStoragePlugin.class);
        registerPlugin(NativeBackupPlugin.class);
        registerPlugin(LiveUpdatePlugin.class);
        LiveUpdatePlugin.prepare(this, bridgeBuilder);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
