package dev.howl.app

import android.content.Context
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.speech.tts.TextToSpeech
import android.util.Log
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * Speaks replies with the local voice server (Phonon "Everly" on your Mac, tts/server.py).
 * If that server is not set or does not answer, Android's built-in voice reads the text instead.
 */
class ReplyPlayer(context: Context) {
    private val app = context.applicationContext
    private val settings = HowlSettings(app)
    private var player: MediaPlayer? = null
    private var tts: TextToSpeech? = null

    companion object {
        private const val TAG = "HowlReply"
        private val http = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS)
            .build()
    }

    /** Call from a background thread. */
    fun speak(text: String) {
        val audio = try { fetch(text) } catch (e: Exception) { Log.w(TAG, "voice server: ${e.message}"); null }
        if (audio != null) play(audio) else speakBuiltIn(text)
    }

    private fun fetch(text: String): File? {
        val base = settings.voiceUrl
        if (base.isEmpty()) return null
        val req = Request.Builder().url("$base/v1/speak")
            .apply { if (settings.apiKey.isNotEmpty()) header("Authorization", "Bearer ${settings.apiKey}") }
            .post(JSONObject().put("text", text).toString().toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(req).execute().use { res ->
            if (!res.isSuccessful) return null
            val bytes = res.body?.bytes() ?: return null
            if (bytes.size < 500) return null
            return File(app.cacheDir, "reply.mp3").apply { writeBytes(bytes) }
        }
    }

    @Synchronized
    private fun play(file: File) {
        stop()
        player = MediaPlayer().apply {
            setAudioAttributes(AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            setDataSource(file.absolutePath)
            setOnCompletionListener { it.release(); if (player === it) player = null }
            prepare()
            start()
        }
    }

    private fun speakBuiltIn(text: String) {
        val engine = tts
        if (engine != null) { engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "howl"); return }
        tts = TextToSpeech(app) { status ->
            if (status == TextToSpeech.SUCCESS) {
                tts?.language = Locale.getDefault()
                tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "howl")
            }
        }
    }

    @Synchronized
    fun stop() {
        player?.let { try { it.stop() } catch (_: Exception) { }; it.release() }
        player = null
        tts?.stop()
    }
}
