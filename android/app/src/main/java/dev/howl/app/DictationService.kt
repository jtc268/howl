package dev.howl.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import android.widget.Toast
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.TimeUnit

/**
 * One press starts listening, the next press stops. The transcript then goes to one of two places:
 *  - Jarvis, when a Jarvis hour is running for the device that was pressed (side key or DJI receiver);
 *  - otherwise, typed into the focused text field (or copied to the clipboard if there is none).
 * "Start Jarvis for two hours" / "Jarvis off" are handled here, per device.
 */
class DictationService : Service() {
    companion object {
        private const val TAG = "HowlDictation"
        const val ACTION_TOGGLE = "dev.howl.app.TOGGLE"
        const val EXTRA_SOURCE = "source"
        private const val CHANNEL = "howl_listening"
        private const val NOTE_ID = 7
        private const val RATE = 16_000
        private const val MAX_SECONDS = 300
        private const val FINAL_WAIT_MS = 4_000L

        @Volatile var listening = false
            private set

        internal val jarvis = JarvisWalkieTimer({ System.currentTimeMillis() })

        fun toggle(context: Context, source: String) {
            val intent = Intent(context, DictationService::class.java)
                .setAction(ACTION_TOGGLE).putExtra(EXTRA_SOURCE, source)
            context.startForegroundService(intent)
        }

        private val batchHttp = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).build()
    }

    private val main = Handler(Looper.getMainLooper())
    private lateinit var settings: HowlSettings
    private lateinit var reply: ReplyPlayer
    private var record: AudioRecord? = null
    private var stream: StreamClient? = null
    private var worker: Thread? = null
    private var source = MicRouter.SOURCE_APP
    private val pcm = ByteArrayOutputStream()

    override fun onCreate() {
        super.onCreate()
        settings = HowlSettings(this)
        reply = ReplyPlayer(this)
        jarvis.attach(this)
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Listening", NotificationManager.IMPORTANCE_LOW))
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        foreground("Ready")
        if (intent?.action == ACTION_TOGGLE) {
            val from = intent.getStringExtra(EXTRA_SOURCE) ?: MicRouter.SOURCE_APP
            if (listening) stopListening() else startListening(from)
        }
        return START_NOT_STICKY
    }

    private fun foreground(text: String) {
        val note = Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Howl")
            .setContentText(text)
            .setOngoing(listening)
            .build()
        if (Build.VERSION.SDK_INT >= 30) startForeground(NOTE_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        else startForeground(NOTE_ID, note)
    }

    private fun beep(tone: Int) = try {
        ToneGenerator(AudioManager.STREAM_NOTIFICATION, 60).startTone(tone, 120)
    } catch (_: Exception) { false }

    private fun toast(msg: String) = main.post { Toast.makeText(this, msg, Toast.LENGTH_SHORT).show() }

    private fun startListening(from: String) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            toast("Open Howl and allow the microphone first."); stopSelf(); return
        }
        val url = settings.streamUrl()
        if (url == null) { toast("Set your speech server in Howl first."); stopSelf(); return }
        source = from
        pcm.reset()
        val minBuf = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val rec = try {
            AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT, maxOf(minBuf, RATE))
        } catch (e: SecurityException) { toast("Microphone not allowed."); return }
        val mic = MicRouter.route(this, rec, from)
        val client = StreamClient(url, settings.apiKey, settings.vocabularyList(),
            onPartial = { },
            onError = { Log.w(TAG, "stream: $it") })
        client.connect()
        record = rec; stream = client; listening = true
        rec.startRecording()
        beep(ToneGenerator.TONE_PROP_BEEP)
        foreground("Listening ($mic). Press again to stop.")
        worker = Thread({
            val buf = ByteArray(1280) // 40 ms
            val limit = RATE * 2 * MAX_SECONDS
            while (listening) {
                val n = rec.read(buf, 0, buf.size)
                if (n <= 0) continue
                val chunk = buf.copyOf(n)
                synchronized(pcm) { pcm.write(chunk) }
                client.send(chunk)
                if (pcm.size() >= limit) { main.post { if (listening) stopListening() }; break }
            }
        }, "howl-mic").also { it.start() }
    }

    private fun stopListening() {
        listening = false
        val rec = record; val client = stream; val from = source
        record = null; stream = null
        beep(ToneGenerator.TONE_PROP_ACK)
        foreground("Transcribing")
        Thread({
            try { worker?.join(500) } catch (_: InterruptedException) { }
            try { rec?.stop() } catch (_: Exception) { }
            rec?.release()
            val audio = synchronized(pcm) { pcm.toByteArray() }
            var text = client?.finish(FINAL_WAIT_MS)
            client?.close()
            if (text.isNullOrBlank()) text = try { batch(audio) } catch (e: Exception) { Log.w(TAG, "batch: ${e.message}"); null }
            deliver(text?.trim().orEmpty(), from)
            main.post { stopForeground(STOP_FOREGROUND_REMOVE); stopSelf() }
        }, "howl-finish").start()
    }

    /** Whole-turn fallback through the same proxy when the live socket failed. */
    private fun batch(audio: ByteArray): String? {
        if (audio.size < RATE) return null
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("file", "turn.wav", Wav.wrap(audio, RATE).toRequestBody("audio/wav".toMediaType()))
            .build()
        val req = Request.Builder().url("${settings.speechUrl}/v1/audio/transcriptions")
            .apply { if (settings.apiKey.isNotEmpty()) header("Authorization", "Bearer ${settings.apiKey}") }
            .post(body).build()
        batchHttp.newCall(req).execute().use { res ->
            if (!res.isSuccessful) return null
            return StreamClient.cleanFillers(JSONObject(res.body?.string().orEmpty()).optString("text"))
        }
    }

    private fun deliver(text: String, from: String) {
        if (text.isEmpty()) { toast("No words heard."); return }
        val device = JarvisDevice.fromTriggerSource(from)
        jarvis.handle(text, device)?.let { confirmation ->
            if (!jarvis.isAnyActive()) JarvisClient.forget()
            reply.speak(confirmation); return
        }
        if (jarvis.isActive(device)) {
            try { reply.speak(JarvisClient(settings).ask(text)) }
            catch (e: Exception) { reply.speak(e.message ?: "Jarvis is unavailable.") }
            return
        }
        if (HowlAccessibilityService.insert(text)) return
        val cm = getSystemService(ClipboardManager::class.java)
        main.post { cm.setPrimaryClip(ClipData.newPlainText("Howl", text)) }
        toast("No text field. Copied to clipboard.")
    }

    override fun onDestroy() {
        listening = false
        record?.release()
        stream?.close()
        super.onDestroy()
    }
}

/** 16-bit mono PCM to a WAV file in memory. */
object Wav {
    fun wrap(pcm: ByteArray, rate: Int): ByteArray {
        val out = ByteArrayOutputStream(pcm.size + 44)
        fun i32(v: Int) = out.write(byteArrayOf(v.toByte(), (v shr 8).toByte(), (v shr 16).toByte(), (v shr 24).toByte()))
        fun i16(v: Int) = out.write(byteArrayOf(v.toByte(), (v shr 8).toByte()))
        out.write("RIFF".toByteArray()); i32(36 + pcm.size); out.write("WAVE".toByteArray())
        out.write("fmt ".toByteArray()); i32(16); i16(1); i16(1); i32(rate); i32(rate * 2); i16(2); i16(16)
        out.write("data".toByteArray()); i32(pcm.size); out.write(pcm)
        return out.toByteArray()
    }
}
