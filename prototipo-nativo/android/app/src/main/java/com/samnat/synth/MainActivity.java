package com.samnat.synth;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.AlertDialog;
import android.app.admin.DevicePolicyManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Color;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioManager;
import android.media.AudioDeviceInfo;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Bundle;
import android.os.Debug;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.OpenableColumns;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.KeyEvent;
import android.view.View;
import android.widget.FrameLayout;
import android.view.Window;
import android.view.WindowManager;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int PICK_SOUNDFONT = 4102;
    private static final int REQUEST_BLUETOOTH_MIDI = 4103;
    private static final int MAX_SLOTS = 6;
    private static final int BG = Color.rgb(232, 235, 240);
    private static final int INK = Color.rgb(34, 46, 64);
    private static final int BLUE = Color.rgb(24, 116, 232);
    private static final List<AudioBufferProfile> AUDIO_BUFFER_PROFILES = createAudioBufferProfiles();

    private static final class AudioBufferProfile {
        final String label;
        final int frames;
        AudioBufferProfile(String label, int frames) { this.label = label; this.frames = frames; }
        @Override public String toString() { return label; }
    }

    private static List<AudioBufferProfile> createAudioBufferProfiles() {
        List<AudioBufferProfile> profiles = new ArrayList<>();
        profiles.add(new AudioBufferProfile("Padrão FluidSynth · 64×16", 64 * 16));
        profiles.add(new AudioBufferProfile("Baixa latência · 128×3", 128 * 3));
        profiles.add(new AudioBufferProfile("Equilibrado · 256×4", 256 * 4));
        profiles.add(new AudioBufferProfile("Estável · 512×4", 512 * 4));
        profiles.add(new AudioBufferProfile("Muito estável · 1024×4", 1024 * 4));
        int[] sizes = {64, 96, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640, 768, 896, 1024};
        int[] periods = {2, 3, 4, 6};
        for (int size : sizes) for (int periodCount : periods) {
            profiles.add(new AudioBufferProfile(size + "×" + periodCount, size * periodCount));
        }
        return profiles;
    }

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService audioQueue = Executors.newSingleThreadExecutor();
    private final ExecutorService fileQueue = Executors.newSingleThreadExecutor();
    private final NativeAudioEngine engine = new NativeAudioEngine();
    private final List<SlotState> slots = new ArrayList<>();
    private final Map<String, Set<Integer>> heldMidiChannels = new HashMap<>();
    private final Set<Integer> activeUiNotes = new HashSet<>();
    private SceneStore sceneStore;
    private AndroidMidiRouter midiRouter;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private List<AndroidMidiRouter.Device> midiDevices = new ArrayList<>();
    private String defaultMidiId = "";
    private String currentSceneName = "";
    private String pendingSceneLearn = "";
    private int pendingVolumeLearnChannel = -1;
    private int importSlot = -1;
    private boolean midiChannelRouting = false;
    private boolean engineReady = false;
    private boolean virtualKeyboardVisible = false;
    private boolean lowBatteryWarningShown = false;
    private double appCpuPercent = 0;
    private double systemCpuPercent = 0;
    private long previousSystemTotalTicks = -1;
    private long previousSystemIdleTicks = -1;
    private int audioBufferFrames = 128 * 4;
    private boolean monitorActive;

    private LinearLayout root;
    private LinearLayout slotList;
    private LinearLayout quickSceneList;
    private LinearLayout scenePadList;
    private final Map<Integer, SeekBar> slotVolumeBars = new HashMap<>();
    private final Map<Integer, TextView> slotVolumeLabels = new HashMap<>();
    private EditText sceneNameInput;
    private Spinner sceneSelector;
    private Spinner globalMidiSpinner;
    private Spinner routeSpinner;
    private TextView statusView;
    private TextView batteryView;
    private TextView midiStatusView;
    private PianoView pianoView;
    private TextView midiIndicatorView;
    private LinearLayout monitorDetailsView;
    private final Map<String, TextView> monitorValues = new HashMap<>();
    private AlertDialog scenesDialog;
    private boolean midiActivityActive;
    private long lastCpuWallTime;
    private long lastCpuProcessTime;

    private final BroadcastReceiver batteryReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (intent == null) return;
            int level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
            int status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_UNKNOWN);
            int percent = scale > 0 ? Math.round(level * 100f / scale) : level;
            boolean charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL;
            batteryViewUpdate(percent, charging);
            if (percent >= 20 || charging) lowBatteryWarningShown = false;
            if (percent >= 0 && percent < 20 && !charging && !lowBatteryWarningShown) {
                lowBatteryWarningShown = true;
                new AlertDialog.Builder(MainActivity.this).setTitle("Bateria baixa")
                    .setMessage("A carga está abaixo de 20%. Conecte o carregador.")
                    .setPositiveButton("OK", null).show();
            }
        }
    };

    private final Runnable monitorTask = new Runnable() {
        @Override public void run() {
            if (!monitorActive) return;
            long wall = SystemClock.elapsedRealtime();
            long cpu = android.os.Process.getElapsedCpuTime();
            if (lastCpuWallTime > 0 && wall > lastCpuWallTime) {
                int cores = Math.max(1, Runtime.getRuntime().availableProcessors());
                appCpuPercent = Math.max(0, Math.min(100,
                    (cpu - lastCpuProcessTime) * 100.0 / ((wall - lastCpuWallTime) * cores)));
            }
            lastCpuWallTime = wall;
            lastCpuProcessTime = cpu;
            systemCpuPercent = readSystemCpuPercent();
            ActivityManager.MemoryInfo memory = new ActivityManager.MemoryInfo();
            ((ActivityManager) getSystemService(ACTIVITY_SERVICE)).getMemoryInfo(memory);
            long totalMb = memory.totalMem / (1024 * 1024);
            long freeMb = memory.availMem / (1024 * 1024);
            final String cpuUsage = String.format(Locale.getDefault(), "App %.0f%%   Sistema %.0f%%",
                appCpuPercent, systemCpuPercent);
            final String ramUsage = String.format(Locale.getDefault(), "%d%% · %d / %d MB",
                totalMb == 0 ? 0 : (totalMb - freeMb) * 100 / totalMb, totalMb - freeMb, totalMb);
            setMonitorValue("CPU", cpuUsage);
            setMonitorValue("RAM", ramUsage);
            setMonitorValue("Voices", "Lendo…");
            setMonitorValue("Buffer", "Lendo…");
            audioQueue.execute(() -> {
                int voices = engine.voiceCount();
                int frames = engine.bufferSizeInFrames();
                runOnUiThread(() -> {
                    if (!monitorActive || monitorDetailsView == null) return;
                    float latency = frames > 0 ? frames * 1000f / 48000f : 0;
                    setMonitorValue("Voices", voices + " / 160 vozes");
                    setMonitorValue("Buffer", frames + " frames · ~" + String.format(Locale.getDefault(), "%.1f ms", latency));
                });
            });
            handler.postDelayed(this, 1000);
        }
    };

    private double readSystemCpuPercent() {
        try (java.io.BufferedReader reader = new java.io.BufferedReader(new java.io.FileReader("/proc/stat"))) {
            String line = reader.readLine();
            if (line == null || !line.startsWith("cpu ")) return 0;
            String[] fields = line.trim().split("\\s+");
            long total = 0;
            for (int i = 1; i < fields.length; i++) total += Long.parseLong(fields[i]);
            long idle = Long.parseLong(fields[4]);
            if (fields.length > 5) idle += Long.parseLong(fields[5]); // iowait
            double percent = 0;
            if (previousSystemTotalTicks >= 0 && total > previousSystemTotalTicks) {
                long totalDelta = total - previousSystemTotalTicks;
                long idleDelta = idle - previousSystemIdleTicks;
                percent = Math.max(0, Math.min(100, (totalDelta - idleDelta) * 100.0 / totalDelta));
            }
            previousSystemTotalTicks = total;
            previousSystemIdleTicks = idle;
            return percent;
        } catch (Exception ignored) { return systemCpuPercent; }
    }

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION |
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_LAYOUT_STABLE |
            View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        Window window = getWindow();
        window.setStatusBarColor(BG);
        window.setNavigationBarColor(BG);
        window.getDecorView().setSystemUiVisibility(window.getDecorView().getSystemUiVisibility() | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);

        sceneStore = new SceneStore(this);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        audioManager = (AudioManager) getSystemService(AUDIO_SERVICE);
        requestInstrumentAudioFocus();
        buildUi();
        midiRouter = new AndroidMidiRouter(this, new AndroidMidiRouter.Listener() {
            @Override public void onDevicesChanged(List<AndroidMidiRouter.Device> devices) {
                midiDevices = devices;
                boolean defaultStillConnected = false;
                for (AndroidMidiRouter.Device device : devices) if (device.id.equals(defaultMidiId)) defaultStillConnected = true;
                if (!defaultStillConnected) defaultMidiId = devices.isEmpty() ? "" : devices.get(0).id;
                refreshMidiControls();
                refreshSlots();
                updateMidiStatus();
            }
            @Override public void onMidiMessage(String id, int status, int data1, int data2, long timestamp) {
                handleMidi(id, status, data1, data2);
            }
        });
        startMidiWithPermission();
        registerReceiver(batteryReceiver, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        // Respect the user's existing media volume after the first launch;
        // initialize to the requested 30% once, then leave their choice alone.
        if (!getPreferences(MODE_PRIVATE).getBoolean("initial-volume-set", false)) {
            audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, Math.max(1, Math.round(audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC) * 0.30f)), 0);
            getPreferences(MODE_PRIVATE).edit().putBoolean("initial-volume-set", true).apply();
        }
        audioQueue.execute(() -> {
            boolean started = engine.start();
            if (started) {
                int preferredOutput = getPreferences(MODE_PRIVATE).getInt("audio-output-id", 0);
                if (preferredOutput != 0) engine.selectOutput(preferredOutput);
                android.content.SharedPreferences preferences = getPreferences(MODE_PRIVATE);
                int savedFrames = preferences.getInt("audio-buffer-frames", 128 * 4);
                audioBufferFrames = savedFrames;
                if (savedFrames > 0) engine.setBufferFrames(savedFrames);
            }
            runOnUiThread(() -> {
                engineReady = started;
                setStatus(started ? "Áudio pronto · FluidSynth nativo / AAudio" : "Falha ao abrir AAudio neste dispositivo.");
                if (started) loadInitialScene();
            });
        });
    }

    private void buildUi() {
        boolean landscape = getResources().getConfiguration().orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE;
        // buildUi replaces the root view; don't keep a reference to a PianoView
        // that is no longer on screen when the keyboard is hidden.
        pianoView = null;
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        root.setPadding(dp(10), dp(5), dp(10), dp(6));
        setContentView(root);
        root.addView(buildHeader(), new LinearLayout.LayoutParams(-1, dp(56)));

        LinearLayout workArea = new LinearLayout(this);
        workArea.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams workParams = new LinearLayout.LayoutParams(-1, 0, 1);
        workParams.topMargin = dp(landscape ? 2 : 3);
        root.addView(workArea, workParams);

        workArea.addView(buildScenesAndActionsArea(landscape), new LinearLayout.LayoutParams(-1, dp(landscape ? 140 : 174)));
        workArea.addView(buildSlotsPanel(), new LinearLayout.LayoutParams(-1, 0, 1));
        if (virtualKeyboardVisible) root.addView(buildPianoPanel(), new LinearLayout.LayoutParams(-1, dp(landscape ? 116 : 146)));
        refreshSlots();
        Intent battery = registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        if (battery != null) batteryReceiver.onReceive(this, battery);
    }

    @Override public void onConfigurationChanged(android.content.res.Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (virtualKeyboardVisible) releaseVirtualKeyboardNotes();
        buildUi();
    }

    private View buildHeader() {
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.VERTICAL);
        LinearLayout topRow = new LinearLayout(this);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.samnat_logo);
        logo.setScaleType(ImageView.ScaleType.FIT_CENTER);
        topRow.addView(logo, new LinearLayout.LayoutParams(dp(50), dp(50)));
        midiIndicatorView = text("●", 23, 0xff98a2b3, true);
        midiIndicatorView.setGravity(Gravity.CENTER);
        midiIndicatorView.setContentDescription("Status MIDI");
        midiIndicatorView.setOnClickListener(v -> showMidiSettingsWindow());
        topRow.addView(midiIndicatorView, new LinearLayout.LayoutParams(dp(30), dp(50)));
        statusView = text("Iniciando áudio…", 10, 0xff667085, false);
        statusView.setGravity(Gravity.CENTER);
        statusView.setMaxLines(1);
        statusView.setEllipsize(android.text.TextUtils.TruncateAt.END);
        topRow.addView(statusView, new LinearLayout.LayoutParams(0, dp(50), 1));
        batteryView = text("🔋 --%", 10, INK, true);
        topRow.addView(batteryView, new LinearLayout.LayoutParams(dp(48), dp(50)));
        FrameLayout exitButton = headerGlyphTile(new ExitGlyph(this), "Sair do app", this::confirmExit);
        LinearLayout.LayoutParams exitParams = new LinearLayout.LayoutParams(dp(50), dp(50));
        exitParams.leftMargin = dp(3);
        topRow.addView(exitButton, exitParams);
        bar.addView(topRow, new LinearLayout.LayoutParams(-1, dp(56)));
        return bar;
    }

    private Button iconButton(String glyph, String description, Runnable action) {
        Button view = button(glyph, description, action);
        view.setTextSize(26);
        view.setMinHeight(dp(48));
        view.setMinimumHeight(dp(48));
        view.setPadding(0, 0, 0, 0);
        return view;
    }

    private Button iconLabelButton(String glyph, String label, String description, Runnable action) {
        Button view = button(glyph + "   " + label, description, action);
        view.setTextSize(16);
        view.setMinHeight(dp(48));
        view.setMinimumHeight(dp(48));
        view.setPadding(dp(4), 0, dp(4), 0);
        if ("Cenas".equals(label)) view.setTextColor(0xff1874e8);
        if ("Add".equals(label)) view.setTextColor(0xff12a150);
        if ("Config".equals(label)) {
            android.text.SpannableString styled = new android.text.SpannableString(glyph + "   " + label);
            styled.setSpan(new android.text.style.RelativeSizeSpan(2f), 0, glyph.length(),
                android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            view.setText(styled);
        }
        return view;
    }

    private View buildScenesAndActionsArea(boolean landscape) {
        LinearLayout area = new LinearLayout(this);
        area.setOrientation(LinearLayout.HORIZONTAL);
        area.setGravity(Gravity.CENTER_VERTICAL);
        area.setPadding(dp(2), dp(2), dp(2), dp(2));

        LinearLayout scenes = new LinearLayout(this);
        scenes.setOrientation(LinearLayout.VERTICAL);
        Button title = button("Cenas", "Abrir gerenciamento de cenas", this::showScenesWindow);
        title.setTextColor(0xff1874e8);
        title.setTextSize(15);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        title.setGravity(Gravity.CENTER_VERTICAL | Gravity.LEFT);
        title.setPadding(0, 0, dp(4), 0);
        title.setMinHeight(dp(landscape ? 27 : 30));
        title.setMinimumHeight(dp(landscape ? 27 : 30));
        title.setBackground(new android.graphics.drawable.RippleDrawable(
            android.content.res.ColorStateList.valueOf(0x221874e8), null, null));
        scenes.addView(title, new LinearLayout.LayoutParams(-1, dp(landscape ? 27 : 30)));
        quickSceneList = new LinearLayout(this);
        quickSceneList.setOrientation(LinearLayout.VERTICAL);
        scenes.addView(quickSceneList, new LinearLayout.LayoutParams(-1, 0, 1));
        LinearLayout.LayoutParams scenesParams = new LinearLayout.LayoutParams(0, -1, 2.2f);
        scenesParams.rightMargin = dp(8);
        area.addView(scenes, scenesParams);

        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.VERTICAL);
        int actionHeight = landscape ? 36 : 46;
        int actionGap = landscape ? 2 : 4;
        Button config = iconLabelButton("⚙", "Config", "Abrir configurações", this::showSettingsMenu);
        actions.addView(config, new LinearLayout.LayoutParams(-1, dp(actionHeight)));
        FrameLayout keyboard = headerGlyphTile(new OctaveKeyboardGlyph(this),
            landscape ? "Teclado virtual de seis oitavas" : "Teclado virtual de três oitavas", () -> {
            if (virtualKeyboardVisible) releaseVirtualKeyboardNotes();
            virtualKeyboardVisible = !virtualKeyboardVisible;
            buildUi();
        });
        LinearLayout.LayoutParams keyboardParams = new LinearLayout.LayoutParams(-1, dp(actionHeight));
        keyboardParams.topMargin = dp(actionGap);
        actions.addView(keyboard, keyboardParams);
        Button add = iconLabelButton("＋", "Add", "Adicionar um timbre", this::addSlot);
        LinearLayout.LayoutParams addParams = new LinearLayout.LayoutParams(-1, dp(actionHeight));
        addParams.topMargin = dp(actionGap);
        actions.addView(add, addParams);
        area.addView(actions, new LinearLayout.LayoutParams(0, -2, 1));

        refreshQuickSceneButtons();
        return area;
    }

    private void refreshQuickSceneButtons() {
        if (quickSceneList == null || sceneStore == null) return;
        quickSceneList.removeAllViews();
        List<SynthScene> scenes = sceneStore.read();
        java.util.Collections.sort(scenes, (a, b) -> Integer.compare(sceneUseCount(b.name), sceneUseCount(a.name)));
        int count = Math.min(4, scenes.size());
        boolean landscape = getResources().getConfiguration().orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE;
        int rowHeight = landscape ? 25 : 31;
        for (int i = 0; i < count; i++) {
            SynthScene scene = scenes.get(i);
            LinearLayout row = new LinearLayout(this);
            row.setGravity(Gravity.CENTER_VERTICAL);
            Button launch = button(scene.name, "Carregar cena " + scene.name, () -> loadScene(scene.name));
            launch.setTextSize(landscape ? 11 : 12);
            launch.setSingleLine(true);
            launch.setEllipsize(android.text.TextUtils.TruncateAt.END);
            launch.setGravity(Gravity.CENTER_VERTICAL | Gravity.LEFT);
            launch.setPadding(dp(8), 0, dp(6), 0);
            launch.setBackground(round(Color.WHITE, 0xffd0d5dd, 7));
            row.addView(launch, new LinearLayout.LayoutParams(0, dp(rowHeight), 1));
            Button learn = button(scene.midiChannel == null ? "Learn" : "♪ " + scene.midiNote,
                "Associar pad/controlador MIDI à cena " + scene.name, () -> {
                    pendingSceneLearn = scene.name;
                    setStatus("MIDI Learn para “" + scene.name + "”: toque o pad que deseja associar.");
                });
            learn.setTextSize(landscape ? 10 : 11);
            LinearLayout.LayoutParams learnParams = new LinearLayout.LayoutParams(dp(58), dp(rowHeight));
            learnParams.leftMargin = dp(4);
            row.addView(learn, learnParams);
            LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(-1, dp(rowHeight));
            if (i > 0) rowParams.topMargin = dp(2);
            quickSceneList.addView(row, rowParams);
        }
        if (count == 0) {
            TextView empty = text("Salve cenas para acesso rápido", 11, 0xff667085, false);
            quickSceneList.addView(empty, new LinearLayout.LayoutParams(-1, -1));
        }
    }

    private int sceneUseCount(String name) {
        return getPreferences(MODE_PRIVATE).getInt("scene-use-count:" + name, 0);
    }

    private Button smallIconButton(String glyph, String description, Runnable action) {
        Button view = button(glyph, description, action);
        view.setTextSize(18);
        view.setMinHeight(dp(34));
        view.setMinimumHeight(dp(34));
        view.setPadding(0, 0, 0, 0);
        return view;
    }

    private FrameLayout headerGlyphTile(View glyph, String description, Runnable action) {
        FrameLayout tile = new FrameLayout(this);
        tile.setBackground(round(Color.WHITE, 0xffd0d5dd, 8));
        tile.setClickable(true);
        tile.setFocusable(true);
        tile.setContentDescription(description);
        tile.setOnClickListener(v -> action.run());
        tile.addView(glyph, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        return tile;
    }

    private void addHeaderItem(LinearLayout row, View item) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, -1, 1);
        params.leftMargin = dp(6);
        params.rightMargin = dp(6);
        row.addView(item, params);
    }

    private final class OctaveKeyboardGlyph extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        OctaveKeyboardGlyph(Context context) { super(context); }
        @Override protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            float w = Math.min(getWidth() * 0.62f, dp(76));
            float h = Math.min(getHeight() * 0.62f, dp(32));
            float left = (getWidth() - w) / 2f;
            float top = (getHeight() - h) / 2f;
            float keyW = w / 7f;
            paint.setColor(Color.WHITE);
            paint.setStyle(Paint.Style.FILL);
            canvas.drawRoundRect(new RectF(left, top, left + w, top + h), dp(3), dp(3), paint);
            paint.setColor(INK);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(dp(1.4f));
            canvas.drawRoundRect(new RectF(left, top, left + w, top + h), dp(3), dp(3), paint);
            for (int key = 1; key < 7; key++) {
                canvas.drawLine(left + key * keyW, top, left + key * keyW, top + h, paint);
            }
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(INK);
            int[] blackAfterWhiteKey = {0, 1, 3, 4, 5};
            float blackW = keyW * 0.56f;
            float blackH = h * 0.62f;
            for (int whiteKey : blackAfterWhiteKey) {
                float x = left + (whiteKey + 1) * keyW - blackW / 2f;
                canvas.drawRoundRect(new RectF(x, top, x + blackW, top + blackH), dp(1.5f), dp(1.5f), paint);
            }
        }
    }

    private final class ExitGlyph extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        ExitGlyph(Context context) { super(context); }
        @Override protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            float scale = Math.min(getWidth(), getHeight()) / 56f;
            canvas.save();
            canvas.translate((getWidth() - 56f * scale) / 2f, (getHeight() - 56f * scale) / 2f);
            canvas.scale(scale, scale);
            paint.setColor(0xffd92d3f);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(3.2f);
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeJoin(Paint.Join.ROUND);
            canvas.drawRoundRect(new RectF(8, 8, 31, 48), 3, 3, paint);
            canvas.drawLine(35, 28, 49, 28, paint);
            canvas.drawLine(43, 21, 50, 28, paint);
            canvas.drawLine(43, 35, 50, 28, paint);
            canvas.restore();
        }
    }

    private void showSettingsMenu() {
        LinearLayout items = new LinearLayout(this);
        items.setOrientation(LinearLayout.VERTICAL);
        items.setPadding(dp(12), dp(4), dp(12), dp(4));
        AlertDialog[] holder = new AlertDialog[1];
        addSettingsItem(items, "♫", "Áudio e buffer", "Saída de som e tamanho do buffer", () -> {
            holder[0].dismiss(); handler.post(this::showAudioSettings);
        });
        addSettingsItem(items, "♬", "Controladores MIDI", "Selecionar controlador e roteamento", () -> {
            holder[0].dismiss(); handler.post(this::showMidiSettingsWindow);
        });
        addSettingsItem(items, "▤", "Monitores", "CPU, RAM, polifonia e buffer estimado", () -> {
            holder[0].dismiss(); handler.post(this::showMonitorWindow);
        });
        holder[0] = new AlertDialog.Builder(this).setTitle("Configurações")
            .setView(items).setNegativeButton("Fechar", null).create();
        showExpandedOptionDialog(holder[0]);
    }

    private void addSettingsItem(LinearLayout parent, String glyph, String title, String description, Runnable action) {
        LinearLayout item = new LinearLayout(this);
        item.setOrientation(LinearLayout.HORIZONTAL);
        item.setGravity(Gravity.CENTER_VERTICAL);
        item.setPadding(dp(12), dp(6), dp(10), dp(6));
        item.setBackground(round(Color.WHITE, 0xffd0d5dd, 10));
        item.setClickable(true);
        item.setFocusable(true);
        item.setContentDescription(title + ". " + description);
        item.setOnClickListener(v -> action.run());
        TextView icon = text(glyph, 32, BLUE, true);
        icon.setGravity(Gravity.CENTER);
        item.addView(icon, new LinearLayout.LayoutParams(dp(48), -1));
        LinearLayout labels = new LinearLayout(this);
        labels.setOrientation(LinearLayout.VERTICAL);
        labels.setGravity(Gravity.CENTER_VERTICAL);
        labels.addView(text(title, 16, INK, true));
        labels.addView(text(description, 12, 0xff667085, false));
        LinearLayout.LayoutParams labelsParams = new LinearLayout.LayoutParams(0, -1, 1);
        labelsParams.leftMargin = dp(8);
        item.addView(labels, labelsParams);
        parent.addView(item, spacedParams(dp(8)));
    }

    private void showExpandedOptionDialog(AlertDialog dialog) {
        dialog.show();
        Window window = dialog.getWindow();
        if (window == null) return;
        android.util.DisplayMetrics metrics = getResources().getDisplayMetrics();
        window.setLayout((int) (metrics.widthPixels * 0.96f), (int) (metrics.heightPixels * 0.90f));
        enlargeDialogButtons(window.getDecorView());
    }

    private void enlargeDialogButtons(View view) {
        if (view instanceof Button) {
            Button optionButton = (Button) view;
            ViewGroup.LayoutParams params = optionButton.getLayoutParams();
            int expandedHeight = dp(54);
            if (params != null && params.height > 0) {
                params.height = Math.max(expandedHeight, Math.round(params.height * 1.5f));
                expandedHeight = params.height;
                optionButton.setLayoutParams(params);
            }
            optionButton.setMinHeight(dp(54));
            optionButton.setMinimumHeight(dp(54));
            if (view.getParent() instanceof View) {
                View parent = (View) view.getParent();
                ViewGroup.LayoutParams parentParams = parent.getLayoutParams();
                if (parentParams != null && parentParams.height > 0 && parentParams.height < expandedHeight) {
                    parentParams.height = expandedHeight;
                    parent.setLayoutParams(parentParams);
                }
            }
        }
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) enlargeDialogButtons(group.getChildAt(i));
        }
    }

    private void showMidiSettingsWindow() {
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(14), dp(4), dp(14), dp(4));
        content.addView(text("Controlador padrão", 13, INK, true));
        globalMidiSpinner = new Spinner(this);
        content.addView(globalMidiSpinner, topMargin(dp(8)));
        content.addView(text("Roteamento das notas", 13, INK, true), topMargin(dp(16)));
        routeSpinner = new Spinner(this);
        content.addView(routeSpinner, topMargin(dp(8)));
        midiStatusView = text("MIDI: buscando…", 12, 0xff667085, false);
        content.addView(midiStatusView, topMargin(dp(8)));
        refreshMidiControls();
        updateMidiStatus();
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("Controladores MIDI")
            .setView(content).setNegativeButton("Fechar", null).create();
        dialog.setOnDismissListener(ignored -> {
            globalMidiSpinner = null;
            routeSpinner = null;
            midiStatusView = null;
        });
        showExpandedOptionDialog(dialog);
    }

    private void showMonitorWindow() {
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(14), dp(8), dp(14), dp(8));
        monitorValues.clear();
        monitorDetailsView = content;
        addMonitorRow(content, "▦", "CPU", "Iniciando…");
        addMonitorRow(content, "▤", "RAM", "Iniciando…");
        addMonitorRow(content, "♫", "Voices", "Iniciando…");
        addMonitorRow(content, "◷", "Buffer", "Iniciando…");
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("Monitores")
            .setView(content).setNegativeButton("Fechar", null).create();
        dialog.setOnDismissListener(ignored -> {
            monitorActive = false;
            monitorDetailsView = null;
            handler.removeCallbacks(monitorTask);
        });
        showExpandedOptionDialog(dialog);
        monitorActive = true;
        lastCpuWallTime = 0;
        handler.removeCallbacks(monitorTask);
        handler.post(monitorTask);
    }

    private void addMonitorRow(LinearLayout parent, String glyph, String key, String initialValue) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(8), dp(4), dp(10), dp(4));
        row.setBackground(round(Color.WHITE, 0xffe1e5eb, 9));
        TextView icon = text(glyph, 30, BLUE, true);
        icon.setGravity(Gravity.CENTER);
        row.addView(icon, new LinearLayout.LayoutParams(dp(48), dp(48)));
        TextView label = text(key, 14, INK, true);
        row.addView(label, new LinearLayout.LayoutParams(dp(90), -2));
        TextView value = text(initialValue, 13, 0xff475467, false);
        value.setGravity(Gravity.CENTER_VERTICAL | Gravity.RIGHT);
        row.addView(value, new LinearLayout.LayoutParams(0, -1, 1));
        monitorValues.put(key, value);
        parent.addView(row, spacedParams(dp(6)));
    }

    private void setMonitorValue(String key, String value) {
        TextView view = monitorValues.get(key);
        if (monitorActive && view != null) view.setText(value);
    }

    private void showScenesWindow() {
        ScrollView content = new ScrollView(this);
        content.setVerticalScrollBarEnabled(false);
        content.setPadding(dp(10), dp(4), dp(10), dp(4));
        content.addView(buildScenePanel());
        refreshSceneControls();
        scenesDialog = new AlertDialog.Builder(this).setTitle("Gerenciar cenas")
            .setView(content).setNegativeButton("Fechar", null).create();
        scenesDialog.setOnDismissListener(ignored -> {
            scenesDialog = null;
            sceneNameInput = null;
            sceneSelector = null;
            scenePadList = null;
        });
        showExpandedOptionDialog(scenesDialog);
    }

    private View buildMidiBar(boolean landscape) {
        LinearLayout panel = panel();
        panel.setPadding(dp(7), dp(3), dp(7), dp(3));
        if (landscape) panel.setOrientation(LinearLayout.HORIZONTAL);
        else panel.setOrientation(LinearLayout.VERTICAL);
        globalMidiSpinner = new Spinner(this);
        routeSpinner = new Spinner(this);
        Button connect = button("✓", "Usar controlador selecionado como padrão", () -> {
            if (globalMidiSpinner.getSelectedItem() instanceof AndroidMidiRouter.Device) {
                AndroidMidiRouter.Device device = (AndroidMidiRouter.Device) globalMidiSpinner.getSelectedItem();
                defaultMidiId = device.id;
                updateMidiStatus();
                refreshSlots();
            }
        });
        Button audioTest = button("♫", "Saída, buffer e teste de áudio", this::showAudioSettings);
        Button keyboardToggle = button(virtualKeyboardVisible ? "⌨✓" : "⌨", "Mostrar ou ocultar o teclado virtual", () -> {
            if (virtualKeyboardVisible) releaseVirtualKeyboardNotes();
            virtualKeyboardVisible = !virtualKeyboardVisible;
            buildUi();
        });
        midiStatusView = text("MIDI: buscando…", 10, 0xff667085, false);
        if (landscape) {
        panel.addView(text("MIDI", 13, INK, true));
            addWeighted(panel, globalMidiSpinner, 1.25f, dp(40), dp(7));
            addWeighted(panel, routeSpinner, 1.05f, dp(40), dp(5));
            panel.addView(connect, new LinearLayout.LayoutParams(dp(42), dp(40)));
            addLeft(panel, audioTest, dp(4));
            addLeft(panel, keyboardToggle, dp(4));
            midiStatusView.setMaxLines(1);
            midiStatusView.setEllipsize(android.text.TextUtils.TruncateAt.END);
            addWeighted(panel, midiStatusView, 0.9f, dp(40), dp(7));
        } else {
            LinearLayout row1 = new LinearLayout(this);
            row1.setGravity(Gravity.CENTER_VERTICAL);
            row1.addView(text("MIDI", 13, INK, true));
            addWeighted(row1, globalMidiSpinner, 1, dp(36), dp(5));
            row1.addView(connect, new LinearLayout.LayoutParams(dp(42), dp(36)));
            panel.addView(row1, new LinearLayout.LayoutParams(-1, dp(36)));
            LinearLayout row2 = new LinearLayout(this);
            row2.setGravity(Gravity.CENTER_VERTICAL);
            addWeighted(row2, routeSpinner, 1, dp(36), 0);
            addLeft(row2, audioTest, dp(4));
            addLeft(row2, keyboardToggle, dp(4));
            addWeighted(row2, midiStatusView, 1.15f, dp(36), dp(5));
            panel.addView(row2, new LinearLayout.LayoutParams(-1, dp(36)));
        }
        return panel;
    }

    private void addWeighted(LinearLayout row, View view, float weight, int height, int leftMargin) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, height, weight);
        if (leftMargin > 0) params.leftMargin = leftMargin;
        row.addView(view, params);
    }

    private void addLeft(LinearLayout row, View view, int leftMargin) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(dp(42), -1);
        params.leftMargin = leftMargin;
        row.addView(view, params);
    }

    private View buildSlotsPanel() {
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackgroundColor(Color.TRANSPARENT);
        panel.setClipChildren(false);
        slotList = new LinearLayout(this);
        slotList.setOrientation(LinearLayout.VERTICAL);
        ScrollView slotScroll = new ScrollView(this);
        slotScroll.setFillViewport(true);
        slotScroll.setVerticalScrollBarEnabled(false);
        slotScroll.setClipToPadding(false);
        slotScroll.setPadding(0, dp(5), 0, dp(5));
        slotScroll.addView(slotList);
        slotList.setClipChildren(false);
        LinearLayout.LayoutParams listParams = new LinearLayout.LayoutParams(-1, 0, 1);
        panel.addView(slotScroll, listParams);
        return panel;
    }

    private View buildScenePanel() {
        LinearLayout panel = panel();
        panel.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout nameRow = new LinearLayout(this);
        nameRow.setGravity(Gravity.CENTER_VERTICAL);
        nameRow.addView(text("Cena ativa", 14, INK, true), new LinearLayout.LayoutParams(dp(86), dp(44)));
        sceneNameInput = new EditText(this);
        sceneNameInput.setSingleLine(true);
        sceneNameInput.setTextSize(14);
        sceneNameInput.setHint("Nome da cena");
        sceneNameInput.setText(currentSceneName);
        nameRow.addView(sceneNameInput, new LinearLayout.LayoutParams(0, dp(44), 1));
        Button save = button("Salvar", "Salvar cena", this::saveScene);
        save.setTextSize(14);
        LinearLayout.LayoutParams saveParams = new LinearLayout.LayoutParams(dp(76), dp(44));
        saveParams.leftMargin = dp(8);
        nameRow.addView(save, saveParams);
        Button create = button("＋", "Criar cena vazia com um slot", () -> {
            if (scenesDialog != null) scenesDialog.dismiss();
            newScene();
        });
        create.setTextSize(22);
        LinearLayout.LayoutParams createParams = new LinearLayout.LayoutParams(dp(48), dp(44));
        createParams.leftMargin = dp(8);
        nameRow.addView(create, createParams);
        panel.addView(nameRow);

        LinearLayout selectRow = new LinearLayout(this);
        selectRow.setGravity(Gravity.CENTER_VERTICAL);
        sceneSelector = new Spinner(this);
        selectRow.addView(sceneSelector, new LinearLayout.LayoutParams(0, dp(44), 1));
        Button load = button("▶", "Carregar cena selecionada", () -> {
            Object selected = sceneSelector.getSelectedItem();
            if (selected != null) loadScene(((SceneChoice) selected).name);
        });
        LinearLayout.LayoutParams loadParams = new LinearLayout.LayoutParams(dp(48), dp(44));
        loadParams.leftMargin = dp(8);
        selectRow.addView(load, loadParams);
        Button delete = button("⌫", "Remover cena selecionada", this::deleteSelectedScene);
        delete.setTextSize(20);
        LinearLayout.LayoutParams deleteParams = new LinearLayout.LayoutParams(dp(48), dp(44));
        deleteParams.leftMargin = dp(8);
        selectRow.addView(delete, deleteParams);
        LinearLayout.LayoutParams selectParams = new LinearLayout.LayoutParams(-1, dp(44));
        selectParams.topMargin = dp(12);
        panel.addView(selectRow, selectParams);

        scenePadList = new LinearLayout(this);
        scenePadList.setOrientation(LinearLayout.HORIZONTAL);
        HorizontalScrollView padScroll = new HorizontalScrollView(this);
        padScroll.setHorizontalScrollBarEnabled(false);
        padScroll.setVerticalScrollBarEnabled(false);
        padScroll.addView(scenePadList, new HorizontalScrollView.LayoutParams(-2, dp(44)));
        LinearLayout.LayoutParams padsParams = new LinearLayout.LayoutParams(-1, dp(44));
        padsParams.topMargin = dp(12);
        panel.addView(padScroll, padsParams);
        return panel;
    }

    private View buildPianoPanel() {
        LinearLayout panel = panel();
        panel.setPadding(dp(9), dp(5), dp(9), dp(6));
        boolean landscape = getResources().getConfiguration().orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE;
        int octaveCount = landscape ? 6 : 3;
        int firstNote = landscape ? 24 : 48;
        TextView title = text("Teclado virtual · " + octaveCount + " oitavas", 12, INK, true);
        panel.addView(title);
        pianoView = new PianoView(this, new PianoView.NoteListener() {
            @Override public void noteOn(int note) {
                activeUiNotes.add(note);
                pianoView.setNoteActive(note, true);
                sendNoteToActiveSlots(note, 100);
                setStatus("Nota " + noteName(note) + " · teclado virtual");
            }
            @Override public void noteOff(int note) {
                activeUiNotes.remove(note);
                pianoView.setNoteActive(note, false);
                for (SlotState slot : slots) if (slot.loaded) engine.noteOff(slot.channel, note);
            }
        }, octaveCount, firstNote);
        LinearLayout.LayoutParams keysParams = new LinearLayout.LayoutParams(-1, 0, 1);
        keysParams.topMargin = dp(4);
        panel.addView(pianoView, keysParams);
        return panel;
    }

    private ScrollView scroll(View child) {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(false);
        scroll.addView(child);
        return scroll;
    }

    private LinearLayout panel() {
        LinearLayout view = new LinearLayout(this);
        view.setOrientation(LinearLayout.VERTICAL);
        view.setPadding(dp(10), dp(8), dp(10), dp(9));
        view.setBackground(round(0xffffffff, 0xffe1e5eb, 10));
        return view;
    }

    private LinearLayout horizontalPanel() {
        LinearLayout view = panel();
        view.setOrientation(LinearLayout.HORIZONTAL);
        view.setGravity(Gravity.CENTER_VERTICAL);
        view.setPadding(dp(8), dp(3), dp(8), dp(3));
        return view;
    }

    private void refreshSlots() {
        if (slotList == null) return;
        slotList.removeAllViews();
        slotVolumeBars.clear();
        slotVolumeLabels.clear();
        boolean landscape = getResources().getConfiguration().orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE;
        for (SlotState slot : slots) {
            LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(-1, dp(landscape ? 94 : 100));
            if (slot.channel > 0) rowParams.topMargin = dp(8);
            slotList.addView(buildSlotRow(slot, landscape), rowParams);
        }
    }

    private View buildSlotRow(SlotState slot, boolean landscape) {
        LinearLayout card = panel();
        card.setPadding(dp(8), dp(2), dp(8), dp(2));
        card.setBackground(round(Color.WHITE, 0xffe1e5eb, 8));
        card.setElevation(dp(3));
        LinearLayout titleRow = new LinearLayout(this);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);
        String name = slot.soundFontName == null || slot.soundFontName.isEmpty()
            ? "Parte " + (slot.channel + 1) + " · sem timbre"
            : slot.soundFontName.replaceFirst("(?i)\\.sf2$", "");
        TextView title = text(categoryIcon(slot.soundFontName) + "  " + name, landscape ? 14 : 15,
            slot.loadError.isEmpty() ? INK : 0xffb42318, true);
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        titleRow.addView(title, new LinearLayout.LayoutParams(0, dp(42), 1));
        Button settings = smallIconButton("⚙", "Configurações da parte " + (slot.channel + 1), () -> openSlotSettings(slot));
        settings.setTextSize(22);
        titleRow.addView(settings, new LinearLayout.LayoutParams(dp(50), dp(42)));
        Button remove = smallIconButton("🗑", "Remover parte " + (slot.channel + 1), () -> removeSlot(slot.channel));
        remove.setTextSize(20);
        remove.setEnabled(slots.size() > 1);
        LinearLayout.LayoutParams removeParams = new LinearLayout.LayoutParams(dp(50), dp(42));
        removeParams.leftMargin = dp(4);
        titleRow.addView(remove, removeParams);
        card.addView(titleRow, new LinearLayout.LayoutParams(-1, dp(42)));

        LinearLayout volumeRow = new LinearLayout(this);
        volumeRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView volumeLabel = text("Vol. " + slot.volume + "%", 13, 0xff475467, true);
        volumeLabel.setGravity(Gravity.CENTER);
        slotVolumeLabels.put(slot.channel, volumeLabel);
        volumeRow.addView(volumeLabel, new LinearLayout.LayoutParams(dp(68), dp(42)));
        SeekBar volume = new SeekBar(this);
        volume.setMax(100);
        volume.setProgress(slot.volume);
        volume.setContentDescription("Volume da parte " + (slot.channel + 1));
        slotVolumeBars.put(slot.channel, volume);
        volumeRow.addView(volume, new LinearLayout.LayoutParams(0, dp(42), 1));
        volume.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int value, boolean fromUser) {
                volumeLabel.setText(value + "%");
                if (fromUser) {
                    slot.volume = value;
                    if (slot.loaded) engine.setVolume(slot.channel, value);
                }
            }
            @Override public void onStartTrackingTouch(SeekBar bar) { }
            @Override public void onStopTrackingTouch(SeekBar bar) { }
        });
        Button learn = button("CC", "Associar um controle MIDI ao volume", () -> {
            pendingVolumeLearnChannel = slot.channel;
            setStatus("MIDI Learn · mova o controle de volume da parte " + (slot.channel + 1));
        });
        learn.setTextSize(16);
        LinearLayout.LayoutParams learnParams = new LinearLayout.LayoutParams(dp(50), dp(42));
        learnParams.leftMargin = dp(16);
        volumeRow.addView(learn, learnParams);
        LinearLayout.LayoutParams volumeParams = new LinearLayout.LayoutParams(-1, dp(42));
        volumeParams.topMargin = dp(8);
        card.addView(volumeRow, volumeParams);
        return card;
    }

    private void openSlotSettings(SlotState slot) {
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(12), dp(4), dp(12), dp(4));
        ScrollView scroll = new ScrollView(this);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.addView(content);

        TextView soundFontStatus = text(slot.loading ? "Carregando timbre…" : slot.loaded ? slot.soundFontName :
            (slot.soundFontName.isEmpty() ? "Nenhum SoundFont escolhido" : slot.soundFontName + " · não carregado"),
            12, slot.loadError.isEmpty() ? 0xff475467 : 0xffb42318, false);
        content.addView(soundFontStatus, new LinearLayout.LayoutParams(-1, dp(36)));
        LinearLayout soundFontButtons = new LinearLayout(this);
        soundFontButtons.addView(button("＋ Arquivo", "Importar arquivo SF2", () -> {
            chooseSoundFont(slot.channel);
        }), new LinearLayout.LayoutParams(0, dp(38), 1));
        LinearLayout.LayoutParams catalogParams = new LinearLayout.LayoutParams(0, dp(38), 1);
        catalogParams.leftMargin = dp(5);
        soundFontButtons.addView(button("☁ Catálogo", "Baixar SoundFont do catálogo", () -> openSoundFontCatalog(slot.channel)), catalogParams);
        content.addView(soundFontButtons);

        Spinner librarySpinner = new Spinner(this);
        List<SoundFontChoice> library = soundFontChoices();
        ArrayAdapter<SoundFontChoice> libraryAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, library);
        libraryAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        librarySpinner.setAdapter(libraryAdapter);
        int librarySelection = 0;
        for (int i = 1; i < library.size(); i++) if (library.get(i).file.getAbsolutePath().equals(slot.soundFontPath)) librarySelection = i;
        librarySpinner.setSelection(librarySelection);
        librarySpinner.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(android.widget.AdapterView<?> parent, View view, int position, long id) {
                if (position <= 0 || position >= library.size()) return;
                SoundFontChoice selected = library.get(position);
                if (selected.file.getAbsolutePath().equals(slot.soundFontPath)) return;
                slot.soundFontPath = selected.file.getAbsolutePath();
                slot.soundFontName = selected.file.getName();
                slot.loadError = "";
                if (engineReady) loadSoundFont(slot, true);
                refreshSlots();
            }
            @Override public void onNothingSelected(android.widget.AdapterView<?> parent) { }
        });
        content.addView(librarySpinner, topMargin(dp(3)));

        Spinner presetSpinner = new Spinner(this);
        presetSpinner.setEnabled(slot.loaded);
        List<String> presets = slot.loaded ? readPresetList(slot) : new ArrayList<>();
        if (presets.isEmpty()) presets.add("Banco " + slot.bank + " · Programa " + slot.program);
        ArrayAdapter<String> presetAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, presets);
        presetAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        presetSpinner.setAdapter(presetAdapter);
        int selectedPreset = presets.indexOf(slot.presetName);
        if (selectedPreset < 0 && slot.loaded) {
            for (int i = 0; i < presets.size(); i++) if (presets.get(i).startsWith(slot.bank + "-" + slot.program + " ·")) { selectedPreset = i; break; }
        }
        if (selectedPreset >= 0) presetSpinner.setSelection(selectedPreset);
        presetSpinner.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(android.widget.AdapterView<?> parent, View view, int position, long id) {
                if (!slot.loaded) return;
                int[] selected = parsePreset(presets.get(position));
                slot.bank = selected[0]; slot.program = selected[1];
                slot.presetName = presets.get(position);
                engine.setProgram(slot.channel, slot.bank, slot.program);
            }
            @Override public void onNothingSelected(android.widget.AdapterView<?> parent) { }
        });
        content.addView(presetSpinner, topMargin(dp(2)));

        content.addView(controlRow("Reverb " + slot.reverb + "%", slot.reverb, value -> {
            slot.reverb = value;
            if (slot.loaded) engine.setReverb(slot.channel, value);
        }));
        content.addView(controlRow("Chorus " + slot.chorus + "%", slot.chorus, value -> {
            slot.chorus = value;
            if (slot.loaded) engine.setChorus(slot.channel, value);
        }));

        LinearLayout options = new LinearLayout(this);
        options.setGravity(Gravity.CENTER_VERTICAL);
        CheckBox modulation = new CheckBox(this);
        modulation.setText("Modulação");
        modulation.setTextSize(11);
        modulation.setChecked(slot.modulationEnabled);
        modulation.setOnCheckedChangeListener((button, checked) -> slot.modulationEnabled = checked);
        options.addView(modulation, new LinearLayout.LayoutParams(0, dp(38), 1));
        Spinner controllerSpinner = new Spinner(this);
        List<AndroidMidiRouter.Device> choices = midiChoices();
        ArrayAdapter<AndroidMidiRouter.Device> controllerAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, choices);
        controllerAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        controllerSpinner.setAdapter(controllerAdapter);
        int selectedDevice = 0;
        for (int i = 1; i < choices.size(); i++) if (choices.get(i).id.equals(slot.controllerId)) selectedDevice = i;
        controllerSpinner.setSelection(selectedDevice);
        controllerSpinner.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(android.widget.AdapterView<?> parent, View view, int position, long id) {
                if (position < choices.size()) slot.controllerId = choices.get(position).id;
            }
            @Override public void onNothingSelected(android.widget.AdapterView<?> parent) { }
        });
        options.addView(controllerSpinner, new LinearLayout.LayoutParams(0, dp(38), 1.35f));
        Button learn = button(slot.volumeCc == null ? "MIDI Learn" : "CC " + slot.volumeCc, "Associar um controle MIDI ao volume", () -> {
            pendingVolumeLearnChannel = slot.channel;
            setStatus("MIDI Learn · mova o controle de volume da parte " + (slot.channel + 1));
        });
        LinearLayout.LayoutParams learnParams = new LinearLayout.LayoutParams(-2, dp(38));
        learnParams.leftMargin = dp(4);
        options.addView(learn, learnParams);
        content.addView(options);

        TextView memory = text(slot.loading ? "Carregando timbre na memória…" : slot.loaded ? "Timbre na memória · 100% estimado" : slot.loadError.isEmpty() ? "Timbre na memória · 0%" : slot.loadError, 10, slot.loadError.isEmpty() ? 0xff667085 : 0xffb42318, false);
        content.addView(memory);
        if (slot.loading) {
            ProgressBar progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
            progress.setIndeterminate(true);
            content.addView(progress, new LinearLayout.LayoutParams(-1, dp(3)));
        }
        LinearLayout actions = new LinearLayout(this);
        Button test = button("♫ Testar", "Tocar uma nota curta desta parte", () -> {
            if (!slot.loaded) { chooseSoundFont(slot.channel); return; }
            engine.noteOn(slot.channel, 60, 95);
            handler.postDelayed(() -> engine.noteOff(slot.channel, 60), 700);
        });
        actions.addView(test, new LinearLayout.LayoutParams(0, dp(38), 1));
        if (slots.size() > 1) {
            LinearLayout.LayoutParams removeParams = new LinearLayout.LayoutParams(0, dp(38), 1);
            removeParams.leftMargin = dp(5);
            actions.addView(button("− Remover parte", "Remover esta parte", () -> removeSlot(slot.channel)), removeParams);
        }
        LinearLayout.LayoutParams actionParams = new LinearLayout.LayoutParams(-1, dp(38));
        actionParams.topMargin = dp(4);
        content.addView(actions, actionParams);
        AlertDialog dialog = new AlertDialog.Builder(this)
            .setTitle("Parte " + (slot.channel + 1) + " · configurações")
            .setView(scroll)
            .setNegativeButton("Fechar", null)
            .create();
        showExpandedOptionDialog(dialog);
    }

    private interface ValueChanged { void changed(int value); }

    private View controlRow(String label, int value, ValueChanged listener) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        TextView caption = text(label, 10, 0xff475467, false);
        row.addView(caption, new LinearLayout.LayoutParams(dp(90), dp(30)));
        SeekBar seek = new SeekBar(this);
        seek.setMax(100);
        seek.setProgress(value);
        row.addView(seek, new LinearLayout.LayoutParams(0, dp(30), 1));
        seek.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                caption.setText(label.substring(0, label.indexOf(' ')) + " " + progress + "%");
                if (fromUser) listener.changed(progress);
            }
            @Override public void onStartTrackingTouch(SeekBar bar) { }
            @Override public void onStopTrackingTouch(SeekBar bar) { }
        });
        return row;
    }

    private void loadInitialScene() {
        List<SynthScene> scenes = sceneStore.read();
        if (scenes.isEmpty()) return;
        String wanted = currentSceneName.isEmpty() ? scenes.get(0).name : currentSceneName;
        loadScene(wanted);
    }

    private void loadScene(String name) {
        SynthScene scene = null;
        for (SynthScene item : sceneStore.read()) if (item.name.equals(name)) { scene = item; break; }
        if (scene == null) return;
        getPreferences(MODE_PRIVATE).edit()
            .putInt("scene-use-count:" + name, sceneUseCount(name) + 1)
            .apply();
        releaseVirtualKeyboardNotes();
        for (int channel = 0; channel < MAX_SLOTS; channel++) engine.clearChannel(channel);
        heldMidiChannels.clear();
        slotPresets.clear();
        slots.clear();
        int count = Math.max(1, Math.min(MAX_SLOTS, scene.slots.size()));
        for (int i = 0; i < count; i++) {
            SlotState slot = scene.slots.get(i).copy();
            slot.channel = i;
            if (slot.soundFontPath.isEmpty() || !new File(slot.soundFontPath).isFile()) {
                File local = findLocalSoundFont(slot.soundFontName);
                if (local != null) slot.soundFontPath = local.getAbsolutePath();
            }
            slots.add(slot);
        }
        currentSceneName = scene.name;
        pendingSceneLearn = "";
        buildUi();
        setStatus("Cena “" + scene.name + "” carregada.");
        for (SlotState slot : slots) {
            if (!slot.soundFontPath.isEmpty()) loadSoundFont(slot, false);
            else if (!slot.soundFontName.isEmpty()) setStatus("Cena pronta; importe “" + slot.soundFontName + "” para ativar a parte " + (slot.channel + 1) + ".");
        }
    }

    private void newScene() {
        if (scenesDialog != null) scenesDialog.dismiss();
        releaseVirtualKeyboardNotes();
        for (int channel = 0; channel < MAX_SLOTS; channel++) engine.clearChannel(channel);
        slotPresets.clear();
        slots.clear();
        slots.add(new SlotState(0));
        currentSceneName = "";
        pendingSceneLearn = "";
        if (sceneNameInput != null) sceneNameInput.setText("");
        buildUi();
        setStatus("Cena nova · um slot vazio. Adicione timbres conforme precisar.");
    }

    private void saveScene() {
        String name = sceneNameInput == null ? "" : sceneNameInput.getText().toString().trim();
        if (name.isEmpty()) { sceneNameInput.setError("Informe um nome para a cena"); return; }
        SynthScene scene = new SynthScene(name);
        for (SlotState slot : slots) scene.slots.add(slot.copy());
        List<SynthScene> scenes = sceneStore.read();
        boolean replaced = false;
        for (int i = 0; i < scenes.size(); i++) if (scenes.get(i).name.equals(name)) {
            scene.midiChannel = scenes.get(i).midiChannel;
            scene.midiNote = scenes.get(i).midiNote;
            scenes.set(i, scene);
            replaced = true;
            break;
        }
        if (!replaced) scenes.add(scene);
        sceneStore.write(scenes);
        currentSceneName = name;
        refreshSceneControls();
        setStatus("Cena “" + name + "” salva.");
    }

    private void deleteSelectedScene() {
        if (sceneSelector == null || !(sceneSelector.getSelectedItem() instanceof SceneChoice)) return;
        String name = ((SceneChoice) sceneSelector.getSelectedItem()).name;
        List<SynthScene> scenes = sceneStore.read();
        for (int i = scenes.size() - 1; i >= 0; i--) if (scenes.get(i).name.equals(name)) scenes.remove(i);
        sceneStore.write(scenes);
        if (name.equals(currentSceneName)) newScene(); else refreshSceneControls();
        setStatus("Cena removida: " + name);
    }

    private void refreshSceneControls() {
        refreshQuickSceneButtons();
        if (sceneSelector == null) return;
        List<SynthScene> scenes = sceneStore.read();
        List<SceneChoice> choices = new ArrayList<>();
        for (SynthScene scene : scenes) choices.add(new SceneChoice(scene.name));
        ArrayAdapter<SceneChoice> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, choices);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        sceneSelector.setAdapter(adapter);
        int selected = 0;
        for (int i = 0; i < choices.size(); i++) if (choices.get(i).name.equals(currentSceneName)) selected = i;
        if (!choices.isEmpty()) sceneSelector.setSelection(selected);
        if (scenePadList != null) {
            scenePadList.removeAllViews();
            for (SynthScene scene : scenes) {
                LinearLayout row = new LinearLayout(this);
                Button launch = button("▶  " + scene.name, "Carregar cena " + scene.name, () -> {
                    loadScene(scene.name);
                    if (scenesDialog != null) scenesDialog.dismiss();
                });
                launch.setSingleLine(true);
                launch.setEllipsize(android.text.TextUtils.TruncateAt.END);
                row.addView(launch, new LinearLayout.LayoutParams(dp(126), dp(34)));
                Button learn = button(scene.midiChannel == null ? "Learn" : "♪ " + scene.midiNote, "Associar pad/controlador MIDI à cena", () -> {
                    pendingSceneLearn = scene.name;
                    setStatus("MIDI Learn para “" + scene.name + "”: toque o pad que deseja associar.");
                });
                LinearLayout.LayoutParams learnParams = new LinearLayout.LayoutParams(dp(50), dp(34));
                learnParams.leftMargin = dp(4);
                row.addView(learn, learnParams);
                LinearLayout.LayoutParams groupParams = new LinearLayout.LayoutParams(-2, dp(36));
                if (scenePadList.getChildCount() > 0) groupParams.leftMargin = dp(5);
                scenePadList.addView(row, groupParams);
            }
        }
    }

    private void addSlot() {
        if (slots.size() >= MAX_SLOTS) { Toast.makeText(this, "Limite de seis partes", Toast.LENGTH_SHORT).show(); return; }
        slots.add(new SlotState(slots.size()));
        refreshSlots();
    }

    private void removeSlot(int channel) {
        if (slots.size() <= 1 || channel < 0 || channel >= slots.size()) return;
        for (int i = 0; i < MAX_SLOTS; i++) engine.clearChannel(i);
        slots.remove(channel);
        for (int i = 0; i < slots.size(); i++) slots.get(i).channel = i;
        refreshSlots();
        for (SlotState slot : slots) if (!slot.soundFontPath.isEmpty()) loadSoundFont(slot, false);
    }

    private void chooseSoundFont(int channel) {
        importSlot = channel;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/octet-stream", "application/x-sf2", "audio/soundfont"});
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(intent, PICK_SOUNDFONT);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_SOUNDFONT || resultCode != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        try { getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION); } catch (Exception ignored) { }
        final int target = importSlot;
        fileQueue.execute(() -> {
            try {
                String name = displayName(uri);
                if (!name.toLowerCase(Locale.ROOT).endsWith(".sf2")) throw new IllegalArgumentException("Selecione um arquivo .sf2");
                File directory = new File(getFilesDir(), "soundfonts");
                if (!directory.exists() && !directory.mkdirs()) throw new IllegalStateException("Não foi possível criar a biblioteca local de SF2");
                String clean = name.replaceAll("[^A-Za-z0-9._() -]", "_");
                File output = new File(directory, clean);
                try (InputStream input = getContentResolver().openInputStream(uri); FileOutputStream stream = new FileOutputStream(output)) {
                    if (input == null) throw new IllegalStateException("O seletor não forneceu acesso ao arquivo");
                    byte[] buffer = new byte[1024 * 256];
                    int length;
                    while ((length = input.read(buffer)) > 0) stream.write(buffer, 0, length);
                }
                runOnUiThread(() -> {
        if (target >= 0 && target < slots.size()) {
                        SlotState slot = slots.get(target);
                        slot.soundFontPath = output.getAbsolutePath();
                        slot.soundFontName = output.getName();
                        slot.loadError = "";
                        refreshSlots();
                        if (engineReady) loadSoundFont(slot, true);
                        else setStatus("SF2 copiado; aguardando o motor de áudio.");
                    } else {
                        refreshSlots();
                        setStatus("SoundFont importado na biblioteca: " + output.getName());
                    }
                });
            } catch (Exception error) {
                runOnUiThread(() -> setStatus("Falha ao importar SF2: " + error.getMessage()));
            }
        });
    }

    private String displayName(Uri uri) {
        String name = "SoundFont.sf2";
        try (android.database.Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (column >= 0) name = cursor.getString(column);
            }
        } catch (Exception ignored) { }
        return name;
    }

    private void openSoundFontCatalog(int channel) {
        importSlot = channel;
        List<SoundFontCatalog.Item> items = SoundFontCatalog.read(this);
        if (items.isEmpty()) { setStatus("Catálogo de SoundFonts vazio."); return; }
        String[] labels = new String[items.size()];
        for (int i = 0; i < items.size(); i++) labels[i] = items.get(i).toString();
        new AlertDialog.Builder(this).setTitle("Baixar SoundFont")
            .setItems(labels, (dialog, which) -> downloadSoundFont(items.get(which)))
            .setNegativeButton("Cancelar", null).show();
    }

    private void downloadSoundFont(SoundFontCatalog.Item item) {
        if (BuildConfig.SOUNDFONT_BASE_URL.isEmpty()) {
            setStatus("URL do catálogo não configurada; importe um arquivo SF2 local.");
            return;
        }
        LinearLayout progressContent = new LinearLayout(this);
        progressContent.setOrientation(LinearLayout.VERTICAL);
        progressContent.setPadding(dp(18), dp(8), dp(18), dp(8));
        TextView progressLabel = text("Conectando ao armazenamento…", 13, INK, false);
        ProgressBar progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setIndeterminate(true);
        progressContent.addView(progressLabel);
        progressContent.addView(progressBar, spacedParams(dp(8)));
        AlertDialog progressDialog = new AlertDialog.Builder(this).setTitle(item.name).setView(progressContent).setNegativeButton("Continuar em segundo plano", null).create();
        progressDialog.show();
        File directory = new File(getFilesDir(), "soundfonts");
        File destination = new File(directory, new File(item.file).getName());
        fileQueue.execute(() -> {
            HttpURLConnection connection = null;
            try {
                if (!directory.exists() && !directory.mkdirs()) throw new IllegalStateException("Não foi possível criar a biblioteca SF2");
                if (destination.isFile() && destination.length() > 128 && isRiffSoundFont(destination)) {
                    runOnUiThread(() -> finishSoundFontDownload(item, destination, progressDialog));
                    return;
                }
                StringBuilder encoded = new StringBuilder(BuildConfig.SOUNDFONT_BASE_URL);
                String[] pathParts = item.file.split("/");
                for (int i = 0; i < pathParts.length; i++) {
                    if (i > 0 && encoded.charAt(encoded.length() - 1) != '/') encoded.append('/');
                    encoded.append(Uri.encode(pathParts[i]));
                }
                connection = (HttpURLConnection) new URL(encoded.toString()).openConnection();
                connection.setConnectTimeout(20000);
                connection.setReadTimeout(60000);
                connection.setRequestProperty("User-Agent", "SamNatSynthAndroid/0.1");
                connection.connect();
                int response = connection.getResponseCode();
                if (response < 200 || response >= 300) throw new IllegalStateException("Servidor respondeu HTTP " + response);
                long total = connection.getContentLengthLong();
                File partial = new File(directory, destination.getName() + ".part");
                try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(partial)) {
                    byte[] buffer = new byte[256 * 1024];
                    long received = 0;
                    int lastPercent = -1;
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        output.write(buffer, 0, count);
                        received += count;
                        if (total > 0) {
                            int percent = (int) Math.min(99, received * 100 / total);
                            if (percent > lastPercent) {
                                lastPercent = percent;
                                runOnUiThread(() -> {
                                    if (progressDialog.isShowing()) {
                                        progressBar.setIndeterminate(false);
                                        progressBar.setProgress(percent);
                                        progressLabel.setText(String.format(Locale.getDefault(), "Baixando · %d%%", percent));
                                    }
                                });
                            }
                        }
                    }
                }
                if (partial.length() < 128 || !isRiffSoundFont(partial)) {
                    partial.delete();
                    throw new IllegalStateException("O arquivo recebido não parece ser um SF2 válido");
                }
                if (destination.exists() && !destination.delete()) throw new IllegalStateException("Não foi possível atualizar o arquivo existente");
                if (!partial.renameTo(destination)) throw new IllegalStateException("Não foi possível concluir a gravação do SoundFont");
                runOnUiThread(() -> finishSoundFontDownload(item, destination, progressDialog));
            } catch (Exception error) {
                runOnUiThread(() -> {
                    if (progressDialog.isShowing()) progressDialog.dismiss();
                    setStatus("Falha ao baixar " + item.name + ": " + error.getMessage());
                });
            } finally {
                if (connection != null) connection.disconnect();
            }
        });
    }

    private boolean isRiffSoundFont(File file) {
        try (InputStream input = new java.io.FileInputStream(file)) {
            byte[] header = new byte[12];
            if (input.read(header) != header.length) return false;
            return header[0] == 'R' && header[1] == 'I' && header[2] == 'F' && header[3] == 'F' &&
                header[8] == 's' && header[9] == 'f' && header[10] == 'b' && header[11] == 'k';
        } catch (Exception ignored) { return false; }
    }

    private void finishSoundFontDownload(SoundFontCatalog.Item item, File file, AlertDialog dialog) {
        if (dialog.isShowing()) dialog.dismiss();
        List<SlotState> destinations = new ArrayList<>();
        if (importSlot >= 0 && importSlot < slots.size()) destinations.add(slots.get(importSlot));
        else for (SlotState slot : slots) {
            if (slot.soundFontPath.isEmpty() && slot.soundFontName.equalsIgnoreCase(file.getName())) destinations.add(slot);
        }
        for (SlotState slot : destinations) {
            slot.soundFontPath = file.getAbsolutePath();
            slot.soundFontName = file.getName();
            slot.loadError = "";
        }
        refreshSlots();
        for (SlotState slot : destinations) if (engineReady) loadSoundFont(slot, true);
        if (destinations.isEmpty()) {
            setStatus("Download concluído: " + item.name);
        }
    }

    private void loadSoundFont(SlotState slot, boolean report) {
        if (!engineReady || slot.soundFontPath.isEmpty()) return;
        final int channel = slot.channel;
        final String path = slot.soundFontPath;
        final long initialPss = Debug.getPss() * 1024L;
        slot.loading = true;
        slot.loaded = false;
        refreshSlots();
        if (report) setStatus("Carregando " + slot.soundFontName + " na parte " + (channel + 1) + "…");
        audioQueue.execute(() -> {
            String result = engine.loadSoundFont(path, channel);
            String[] lines = result.split("\n");
            boolean ok = lines.length > 0 && lines[0].equals("OK");
            List<String> presets = new ArrayList<>();
            if (ok) for (int i = 1; i < lines.length; i++) {
                String[] parts = lines[i].split("\t", 3);
                if (parts.length == 3) presets.add(parts[0] + "-" + parts[1] + " · " + parts[2]);
            }
            runOnUiThread(() -> {
                if (channel >= slots.size() || slots.get(channel) != slot) return;
                slot.loaded = ok;
                slot.loading = false;
                slot.loadError = ok ? "" : result.replace("ERRO: ", "");
                if (ok) {
                    if (!presets.isEmpty()) {
                        boolean found = false;
                        for (String preset : presets) if (preset.startsWith(slot.bank + "-" + slot.program + " ·")) { slot.presetName = preset; found = true; break; }
                        if (!found) {
                            String[] first = presets.get(0).split(" · ", 2);
                            int[] values = parsePreset(first[0]);
                            slot.bank = values[0]; slot.program = values[1]; slot.presetName = presets.get(0);
                        }
                    }
                    slotPresets.put(channel, presets);
                    engine.setProgram(channel, slot.bank, slot.program);
                    engine.setVolume(channel, slot.volume);
                    engine.setReverb(channel, slot.reverb);
                    engine.setChorus(channel, slot.chorus);
                    refreshSlots();
                    if (report) setStatus("SF2 pronto · " + slot.soundFontName + " · " + Math.max(0, Debug.getPss() * 1024L - initialPss) / (1024 * 1024) + " MB adicionais no processo.");
                } else {
                    refreshSlots();
                    setStatus("Falha ao carregar " + slot.soundFontName + ": " + slot.loadError);
                }
            });
        });
    }

    private List<String> readPresetList(SlotState slot) {
        // Presets are returned by the native loader and kept in the UI during
        // the current process; if a saved scene loads, its program remains selectable.
        return new ArrayList<>(slotPresets.getOrDefault(slot.channel, new ArrayList<>()));
    }

    private List<SoundFontChoice> soundFontChoices() {
        List<SoundFontChoice> result = new ArrayList<>();
        result.add(new SoundFontChoice(null));
        File directory = new File(getFilesDir(), "soundfonts");
        File[] files = directory.listFiles((parent, name) -> name.toLowerCase(Locale.ROOT).endsWith(".sf2"));
        if (files != null) {
            java.util.Arrays.sort(files, (a, b) -> a.getName().compareToIgnoreCase(b.getName()));
            for (File file : files) result.add(new SoundFontChoice(file));
        }
        return result;
    }

    private final Map<Integer, List<String>> slotPresets = new HashMap<>();

    private File findLocalSoundFont(String expectedName) {
        if (expectedName == null || expectedName.isEmpty()) return null;
        File dir = new File(getFilesDir(), "soundfonts");
        File exact = new File(dir, expectedName);
        if (exact.isFile()) return exact;
        File[] files = dir.listFiles((parent, name) -> name.equalsIgnoreCase(expectedName));
        return files == null || files.length == 0 ? null : files[0];
    }

    private void runAudioTest() {
        if (!engineReady) { setStatus("O motor de áudio ainda está iniciando."); return; }
        engine.testTone(true);
        setStatus("Teste de áudio · seno de 440 Hz por 2 segundos");
        handler.postDelayed(() -> {
            engine.testTone(false);
            setStatus("Teste de áudio finalizado.");
        }, 2000);
    }

    private void showAudioSettings() {
        AudioDeviceInfo[] available = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        List<Integer> outputIds = new ArrayList<>();
        List<String> outputNames = new ArrayList<>();
        outputIds.add(0);
        outputNames.add("Padrão Android · troca automática");
        for (AudioDeviceInfo device : available) {
            if (!device.isSink() || !isSelectableOutput(device.getType())) continue;
            outputIds.add(device.getId());
            outputNames.add(device.getProductName() + " · " + audioDeviceType(device.getType()));
        }

        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(16), dp(4), dp(16), dp(4));
        content.addView(text("Saída de áudio", 12, INK, true));
        Spinner outputSpinner = new Spinner(this);
        ArrayAdapter<String> outputAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, outputNames);
        outputAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        outputSpinner.setAdapter(outputAdapter);
        int savedOutput = getPreferences(MODE_PRIVATE).getInt("audio-output-id", 0);
        int selectedOutput = outputIds.indexOf(savedOutput);
        outputSpinner.setSelection(Math.max(0, selectedOutput));
        content.addView(outputSpinner, topMargin(dp(8)));

        content.addView(text("Buffer alvo · o AAudio arredonda para os blocos aceitos pelo aparelho", 11, 0xff475467, false), topMargin(dp(10)));
        Spinner bufferSpinner = new Spinner(this);
        List<String> bufferNames = new ArrayList<>();
        for (AudioBufferProfile profile : AUDIO_BUFFER_PROFILES) {
            bufferNames.add(profile.label + " · " + profile.frames + " frames");
        }
        ArrayAdapter<String> bufferAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, bufferNames);
        bufferAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        bufferSpinner.setAdapter(bufferAdapter);
        int bufferIndex = 1;
        int currentFrames = audioBufferFrames > 0 ? audioBufferFrames : 128 * 4;
        int closestDistance = Integer.MAX_VALUE;
        for (int i = 0; i < AUDIO_BUFFER_PROFILES.size(); i++) {
            int distance = Math.abs(AUDIO_BUFFER_PROFILES.get(i).frames - currentFrames);
            if (distance < closestDistance) { closestDistance = distance; bufferIndex = i; }
        }
        bufferSpinner.setSelection(bufferIndex);
        content.addView(bufferSpinner, topMargin(dp(8)));

        TextView bufferInfo = text("Buffer atual: consultando…", 10, 0xff667085, false);
        content.addView(bufferInfo, topMargin(dp(3)));
        Button apply = button("Aplicar saída e buffer", "Aplicar as configurações de áudio", () -> { });
        LinearLayout.LayoutParams applyParams = new LinearLayout.LayoutParams(-1, dp(40));
        applyParams.topMargin = dp(10);
        content.addView(apply, applyParams);
        Button test = button("♫ Testar som · 440 Hz", "Tocar um tom de teste por dois segundos", () -> { });
        LinearLayout.LayoutParams testParams = new LinearLayout.LayoutParams(-1, dp(40));
        testParams.topMargin = dp(5);
        content.addView(test, testParams);

        AlertDialog dialog = new AlertDialog.Builder(this)
            .setTitle("Áudio")
            .setView(content)
            .setNegativeButton("Fechar", null)
            .create();
        apply.setOnClickListener(view -> {
            if (!engineReady) { setStatus("O motor de áudio ainda está iniciando."); return; }
            int outputIndex = Math.max(0, outputSpinner.getSelectedItemPosition());
            int outputId = outputIds.get(outputIndex);
            String outputName = outputNames.get(outputIndex);
            AudioBufferProfile profile = AUDIO_BUFFER_PROFILES.get(
                Math.max(0, Math.min(AUDIO_BUFFER_PROFILES.size() - 1, bufferSpinner.getSelectedItemPosition())));
            apply.setEnabled(false);
            audioQueue.execute(() -> {
                boolean outputChanged = engine.selectOutput(outputId);
                int actualFrames = outputChanged ? engine.setBufferFrames(profile.frames) : -1;
                int framesPerBurst = engine.framesPerBurst();
                runOnUiThread(() -> {
                    apply.setEnabled(true);
                    if (outputChanged && actualFrames >= 0) {
                        audioBufferFrames = profile.frames;
                        getPreferences(MODE_PRIVATE).edit()
                            .putInt("audio-output-id", outputId)
                            .putInt("audio-buffer-frames", profile.frames)
                            .apply();
                        float latencyMs = actualFrames * 1000f / 48000f;
                        bufferInfo.setText("Aplicado: alvo " + profile.frames + " · AAudio " + actualFrames + " frames (~" + String.format(Locale.getDefault(), "%.1f", latencyMs) + " ms; burst " + framesPerBurst + ")");
                        setStatus("Áudio: " + outputName + " · " + profile.label);
                    } else {
                        bufferInfo.setText("Não foi possível aplicar; a rota anterior foi mantida.");
                        setStatus("Falha ao aplicar a saída de áudio.");
                    }
                });
            });
        });
        test.setOnClickListener(view -> runAudioTest());
        showExpandedOptionDialog(dialog);
        if (engineReady) {
            audioQueue.execute(() -> {
                int burst = engine.framesPerBurst();
                int bufferFrames = engine.bufferSizeInFrames();
                runOnUiThread(() -> bufferInfo.setText(bufferFrames > 0
                    ? "Atual: " + bufferFrames + " frames (~" + String.format(Locale.getDefault(), "%.1f", bufferFrames * 1000f / 48000f) + " ms) · quantum " + burst + " frames"
                    : "Buffer indisponível no momento."));
            });
        }
    }

    private void chooseAudioOutput() {
        AudioDeviceInfo[] available = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        List<AudioDeviceInfo> outputs = new ArrayList<>();
        List<String> labels = new ArrayList<>();
        labels.add("Padrão Android · troca automática");
        for (AudioDeviceInfo device : available) {
            if (!device.isSink() || !isSelectableOutput(device.getType())) continue;
            outputs.add(device);
            labels.add(device.getProductName() + " · " + audioDeviceType(device.getType()));
        }
        new AlertDialog.Builder(this).setTitle("Saída de áudio").setItems(labels.toArray(new String[0]), (dialog, which) -> {
            int deviceId = which == 0 ? 0 : outputs.get(which - 1).getId();
            String deviceName = labels.get(which);
            audioQueue.execute(() -> {
                boolean selected = engine.selectOutput(deviceId);
                if (selected) getPreferences(MODE_PRIVATE).edit().putInt("audio-output-id", deviceId).apply();
                runOnUiThread(() -> setStatus(selected ? "Saída de áudio: " + deviceName : "Não foi possível abrir essa saída. O Android manterá a rota padrão."));
            });
        }).setNegativeButton("Cancelar", null).show();
    }

    private String audioDeviceType(int type) {
        switch (type) {
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: return "alto-falante";
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE: return "auricular";
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES: return "fone";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: return "headset";
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP: return "Bluetooth";
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO: return "Bluetooth chamada";
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_ACCESSORY: return "USB";
            case AudioDeviceInfo.TYPE_HDMI:
            case AudioDeviceInfo.TYPE_HDMI_ARC:
            case AudioDeviceInfo.TYPE_HDMI_EARC: return "HDMI";
            default: return "áudio Android";
        }
    }

    private boolean isSelectableOutput(int type) {
        switch (type) {
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER:
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE:
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO:
            case AudioDeviceInfo.TYPE_BLE_HEADSET:
            case AudioDeviceInfo.TYPE_BLE_SPEAKER:
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_ACCESSORY:
            case AudioDeviceInfo.TYPE_HDMI:
            case AudioDeviceInfo.TYPE_HDMI_ARC:
            case AudioDeviceInfo.TYPE_HDMI_EARC:
            case AudioDeviceInfo.TYPE_HEARING_AID:
            case AudioDeviceInfo.TYPE_LINE_ANALOG:
            case AudioDeviceInfo.TYPE_LINE_DIGITAL:
                return true;
            default: return false;
        }
    }

    private void sendNoteToActiveSlots(int note, int velocity) {
        for (SlotState slot : slots) if (slot.loaded) engine.noteOn(slot.channel, note, velocity);
    }

    private void releaseVirtualKeyboardNotes() {
        for (Integer note : new HashSet<>(activeUiNotes)) {
            for (SlotState slot : slots) if (slot.loaded) engine.noteOff(slot.channel, note);
        }
        activeUiNotes.clear();
    }

    private void handleMidi(String deviceId, int status, int data1, int data2) {
        if (status >= 0xf0) return;
        flashMidiActivity();
        int command = status & 0xf0;
        int midiChannel = status & 0x0f;
        if ((command == 0x90 && data2 > 0) && !pendingSceneLearn.isEmpty()) {
            saveSceneMidiTrigger(pendingSceneLearn, midiChannel, data1);
            return;
        }
        if (command == 0x90 && data2 > 0) {
            for (SynthScene scene : sceneStore.read()) if (scene.midiChannel != null && scene.midiNote != null && scene.midiChannel == midiChannel && scene.midiNote == data1) {
                runOnUiThread(() -> loadScene(scene.name));
                return;
            }
        }
        List<SlotState> targets = routedSlots(deviceId, midiChannel);
        String key = deviceId + ":" + midiChannel + ":" + data1;
        if (command == 0x90 && data2 > 0) {
            Set<Integer> channels = new HashSet<>();
            for (SlotState slot : targets) if (slot.loaded) { engine.noteOn(slot.channel, data1, data2); channels.add(slot.channel); }
            heldMidiChannels.put(key, channels);
            if (virtualKeyboardVisible && pianoView != null) runOnUiThread(() -> { if (pianoView != null) pianoView.setNoteActive(data1, true); });
        } else if (command == 0x80 || command == 0x90) {
            Set<Integer> channels = heldMidiChannels.remove(key);
            if (channels != null) for (Integer channel : channels) engine.noteOff(channel, data1);
            if (virtualKeyboardVisible && pianoView != null) runOnUiThread(() -> { if (pianoView != null) pianoView.setNoteActive(data1, false); });
        } else if (command == 0xb0) {
            if (pendingVolumeLearnChannel >= 0 && targetForLearn(deviceId, pendingVolumeLearnChannel)) {
                SlotState slot = slots.get(pendingVolumeLearnChannel);
                slot.volumeCc = data1;
                pendingVolumeLearnChannel = -1;
                runOnUiThread(() -> { refreshSlots(); setStatus("CC " + data1 + " associado ao volume."); });
                return;
            }
            for (SlotState slot : targets) {
                if (data1 == 64 || (data1 == 1 && slot.modulationEnabled)) engine.controlChange(slot.channel, data1, data2);
                if (slot.volumeCc != null && slot.volumeCc == data1) {
                    slot.volume = Math.round(data2 * 100f / 127f);
                    engine.setVolume(slot.channel, slot.volume);
                    runOnUiThread(() -> updateSlotVolumeUi(slot));
                }
            }
        } else if (command == 0xe0) {
            int bend = data1 | (data2 << 7);
            for (SlotState slot : targets) if (slot.loaded) engine.pitchBend(slot.channel, bend);
        }
    }

    private void updateSlotVolumeUi(SlotState slot) {
        SeekBar volume = slotVolumeBars.get(slot.channel);
        TextView label = slotVolumeLabels.get(slot.channel);
        if (volume != null && volume.getProgress() != slot.volume) volume.setProgress(slot.volume);
        if (label != null) label.setText(slot.volume + "%");
    }

    private boolean targetForLearn(String deviceId, int channel) {
        if (channel < 0 || channel >= slots.size()) return false;
        String selected = slots.get(channel).controllerId;
        return (selected.isEmpty() ? defaultMidiId : selected).equals(deviceId);
    }

    private List<SlotState> routedSlots(String deviceId, int midiChannel) {
        List<SlotState> result = new ArrayList<>();
        for (SlotState slot : slots) {
            String selected = slot.controllerId.isEmpty() ? defaultMidiId : slot.controllerId;
            if (!selected.equals(deviceId)) continue;
            if (midiChannelRouting && midiChannel != slot.channel) continue;
            result.add(slot);
        }
        return result;
    }

    private void saveSceneMidiTrigger(String name, int channel, int note) {
        List<SynthScene> scenes = sceneStore.read();
        for (SynthScene scene : scenes) if (scene.name.equals(name)) { scene.midiChannel = channel; scene.midiNote = note; break; }
        sceneStore.write(scenes);
        pendingSceneLearn = "";
        runOnUiThread(() -> { refreshSceneControls(); setStatus("Pad MIDI associado à cena “" + name + "”."); });
    }

    private void refreshMidiControls() {
        if (globalMidiSpinner == null) return;
        List<AndroidMidiRouter.Device> choices = midiChoices();
        ArrayAdapter<AndroidMidiRouter.Device> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, choices);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        globalMidiSpinner.setAdapter(adapter);
        for (int i = 1; i < choices.size(); i++) if (choices.get(i).id.equals(defaultMidiId)) globalMidiSpinner.setSelection(i);
        List<String> routes = new ArrayList<>();
        routes.add("Todas as partes");
        routes.add("Canal MIDI correspondente");
        ArrayAdapter<String> routeAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, routes);
        routeAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        routeSpinner.setAdapter(routeAdapter);
        routeSpinner.setSelection(midiChannelRouting ? 1 : 0);
        routeSpinner.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(android.widget.AdapterView<?> parent, View view, int position, long id) { midiChannelRouting = position == 1; }
            @Override public void onNothingSelected(android.widget.AdapterView<?> parent) { }
        });
        globalMidiSpinner.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(android.widget.AdapterView<?> parent, View view, int position, long id) {
                if (position > 0 && position < choices.size()) defaultMidiId = choices.get(position).id;
            }
            @Override public void onNothingSelected(android.widget.AdapterView<?> parent) { }
        });
    }

    private List<AndroidMidiRouter.Device> midiChoices() {
        List<AndroidMidiRouter.Device> result = new ArrayList<>();
        result.add(new AndroidMidiRouter.Device("", "Padrão · primeiro controlador"));
        result.addAll(midiDevices);
        return result;
    }

    private void updateMidiStatus() {
        String name = "nenhum";
        for (AndroidMidiRouter.Device device : midiDevices) if (device.id.equals(defaultMidiId)) name = device.name;
        if (midiStatusView != null) midiStatusView.setText("MIDI " + midiDevices.size() + " · " + name);
        if (midiIndicatorView != null && !midiActivityActive) {
            midiIndicatorView.setTextColor(midiDevices.isEmpty() ? 0xff98a2b3 : 0xff12b76a);
            midiIndicatorView.setContentDescription(midiDevices.isEmpty() ? "Nenhum controlador MIDI conectado" : "Controlador MIDI conectado");
        }
    }

    private void flashMidiActivity() {
        runOnUiThread(() -> {
            if (midiIndicatorView == null) return;
            midiActivityActive = true;
            midiIndicatorView.setTextColor(0xff12b76a);
            handler.postDelayed(() -> {
                midiActivityActive = false;
                updateMidiStatus();
            }, 180);
        });
    }

    private void startMidiWithPermission() {
        if (android.os.Build.VERSION.SDK_INT >= 31 &&
            checkSelfPermission(android.Manifest.permission.BLUETOOTH_CONNECT) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{android.Manifest.permission.BLUETOOTH_CONNECT}, REQUEST_BLUETOOTH_MIDI);
            return;
        }
        midiRouter.start();
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_BLUETOOTH_MIDI && midiRouter != null) {
            // USB MIDI remains usable even if the user declines Bluetooth MIDI.
            midiRouter.start();
        }
    }

    private void batteryViewUpdate(int percent, boolean charging) {
        if (batteryView == null) return;
        String symbol = charging ? "⚡" : (percent < 20 ? "🪫" : "🔋");
        batteryView.setText(symbol + " " + Math.max(0, percent) + "%");
        batteryView.setTextColor(percent < 20 && !charging ? 0xffb42318 : INK);
    }

    private void confirmExit() {
        new AlertDialog.Builder(this).setTitle("Sair do SamNat Synth")
            .setMessage("No Android original, um APK comum não pode desligar o aparelho. Sairá do instrumento e voltará à tela inicial do Android.")
            .setNegativeButton("Cancelar", null)
            .setPositiveButton("Sair", (dialog, which) -> {
                try {
                    DevicePolicyManager dpm = (DevicePolicyManager) getSystemService(DEVICE_POLICY_SERVICE);
                    if (dpm.isLockTaskPermitted(getPackageName())) stopLockTask();
                } catch (Exception ignored) { }
                finishAffinity();
            }).show();
    }

    private void requestInstrumentAudioFocus() {
        AudioAttributes attributes = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build();
        AudioManager.OnAudioFocusChangeListener listener = change -> {
            if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                for (int channel = 0; channel < MAX_SLOTS; channel++) engine.allNotesOff(channel);
            }
        };
        audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attributes)
            .setOnAudioFocusChangeListener(listener, handler)
            .setWillPauseWhenDucked(true)
            .build();
        audioManager.requestAudioFocus(audioFocusRequest);
    }

    private void setStatus(String message) {
        if (statusView != null) statusView.setText(message);
        if (midiStatusView != null && message.startsWith("MIDI")) midiStatusView.setText(message);
    }

    private void runBrightness(int direction) {
        WindowManager.LayoutParams params = getWindow().getAttributes();
        float current = params.screenBrightness < 0 ? 0.5f : params.screenBrightness;
        params.screenBrightness = Math.max(0.05f, Math.min(1f, current + direction * 0.08f));
        getWindow().setAttributes(params);
        setStatus("Brilho " + Math.round(params.screenBrightness * 100) + "%");
    }

    @Override public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BRIGHTNESS_DOWN || keyCode == KeyEvent.KEYCODE_F5) { runBrightness(-1); return true; }
        if (keyCode == KeyEvent.KEYCODE_BRIGHTNESS_UP || keyCode == KeyEvent.KEYCODE_F6) { runBrightness(1); return true; }
        return super.onKeyDown(keyCode, event);
    }

    @Override protected void onResume() {
        super.onResume();
        handler.removeCallbacks(monitorTask);
        if (monitorActive) handler.post(monitorTask);
        try {
            DevicePolicyManager dpm = (DevicePolicyManager) getSystemService(DEVICE_POLICY_SERVICE);
            if (dpm.isDeviceOwnerApp(getPackageName())) {
                android.content.ComponentName admin = new android.content.ComponentName(this, com.samnat.synth.admin.KioskAdminReceiver.class);
                dpm.setLockTaskPackages(admin, new String[]{getPackageName()});
            }
            if (dpm.isLockTaskPermitted(getPackageName())) startLockTask();
        } catch (Exception ignored) { }
    }

    @Override protected void onDestroy() {
        handler.removeCallbacks(monitorTask);
        try { unregisterReceiver(batteryReceiver); } catch (Exception ignored) { }
        if (midiRouter != null) midiRouter.stop();
        if (audioManager != null && audioFocusRequest != null) audioManager.abandonAudioFocusRequest(audioFocusRequest);
        fileQueue.shutdown();
        audioQueue.execute(engine::close);
        audioQueue.shutdown();
        super.onDestroy();
    }

    private void parsePresetList(SlotState slot, String raw) {
        List<String> presets = new ArrayList<>();
        String[] lines = raw.split("\n");
        for (int i = 1; i < lines.length; i++) {
            String[] parts = lines[i].split("\t", 3);
            if (parts.length == 3) presets.add(parts[0] + "-" + parts[1] + " · " + parts[2]);
        }
        slotPresets.put(slot.channel, presets);
    }

    private int[] parsePreset(String line) {
        try {
            String[] pieces = line.split(" ·", 2)[0].split("-", 2);
            return new int[]{Integer.parseInt(pieces[0]), Integer.parseInt(pieces[1])};
        } catch (Exception ignored) { return new int[]{0, 0}; }
    }

    private int dp(float value) { return Math.round(value * getResources().getDisplayMetrics().density); }
    private TextView text(String value, int size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        view.setGravity(Gravity.CENTER_VERTICAL);
        return view;
    }
    private Button button(String value, String description, Runnable action) {
        Button view = new Button(this);
        view.setText(value);
        view.setTextSize(11);
        view.setMinHeight(dp(36));
        view.setMinimumHeight(dp(36));
        view.setPadding(dp(6), 0, dp(6), 0);
        view.setAllCaps(false);
        view.setTextColor(INK);
        view.setBackground(round(0xffffffff, 0xffd0d5dd, 8));
        view.setContentDescription(description);
        view.setOnClickListener(v -> action.run());
        return view;
    }
    private GradientDrawable round(int color, int stroke, int radius) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(radius));
        drawable.setStroke(dp(1), stroke);
        return drawable;
    }
    private LinearLayout.LayoutParams spacedParams(int top) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = top;
        return params;
    }
    private LinearLayout.LayoutParams topMargin(int top) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = top;
        return params;
    }
    private String categoryIcon(String name) {
        String lower = name == null ? "" : name.toLowerCase(Locale.ROOT);
        if (lower.contains("piano")) return "🎹";
        if (lower.contains("string") || lower.contains("violin")) return "🎻";
        if (lower.contains("organ")) return "🎼";
        if (lower.contains("pad")) return "☁";
        if (lower.contains("bass")) return "🎸";
        if (lower.contains("bell") || lower.contains("fx")) return "🔔";
        return "🎵";
    }
    private String noteName(int note) {
        String[] names = {"C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"};
        return names[note % 12] + (note / 12 - 1);
    }

    private static final class SceneChoice {
        final String name;
        SceneChoice(String name) { this.name = name; }
        @Override public String toString() { return name; }
    }

    private static final class SoundFontChoice {
        final File file;
        SoundFontChoice(File file) { this.file = file; }
        @Override public String toString() { return file == null ? "Biblioteca · selecione um timbre" : file.getName(); }
    }
}
