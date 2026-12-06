package dev.howl.app

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Live dictation over the two-pass STT proxy's realtime WebSocket.
 * Sends 16 kHz mono 16-bit PCM, shows Nemotron partials as they arrive, and keeps the
 * two-pass final (Parakeet when it answers in time) from the `completed` event.
 * Audio sent before the session is ready is buffered, so the first word is never lost.
 */
class StreamClient(
    private val url: String,
    private val apiKey: String,
    private val vocabulary: List<String>,
    private val onPartial: (String) -> Unit = {},
    private val onError: (String) -> Unit = {},
) {
    companion object {
        private val http = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()

        fun sessionUpdate(words: List<String>): JSONObject = JSONObject()
            .put("type", "session.update")
            .put("session", JSONObject()
                .put("sample_rate", 16000)
                .put("speech_contexts", JSONArray().put(JSONObject().put("phrases", JSONArray(words.take(100))))))

        /** Drops "um", "uh" and "erm" without touching words that contain them. */
        fun cleanFillers(text: String): String = text
            .replace(Regex("(?i)(?<![\\w'-])(?:um+|uh+|erm)(?![\\w'-])[, ]*"), "")
            .replace(Regex("[ \\t]{2,}"), " ")
            .trim()
    }

    private val lock = Any()
    private var socket: WebSocket? = null
    private val buffered = ArrayDeque<ByteArray>()
    private val segments = mutableListOf<String>()
    private var partial = ""
    private var ready = false
    private var closed = false
    private var failed = false
    private var commitRequested = false
    private val finished = CountDownLatch(1)

    fun connect() {
        val request = Request.Builder().url(url)
            .apply { if (apiKey.isNotEmpty()) header("Authorization", "Bearer $apiKey") }
            .build()
        synchronized(lock) {
            if (closed) return
            socket = http.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    // Messages on one socket stay in order, so audio may follow session.update at once.
                    if (!webSocket.send(sessionUpdate(vocabulary).toString())) fail("Speech connection closed")
                    else markReady()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    try { receive(JSONObject(text)) } catch (_: Exception) { fail("Invalid speech response") }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    fail("Speech server unreachable")
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(code, reason)
                    if (finished.count > 0) fail("Speech server closed early")
                }
            })
        }
    }

    private fun markReady() = synchronized(lock) {
        if (ready || closed || failed) return@synchronized
        ready = true
        while (buffered.isNotEmpty()) {
            if (socket?.send(buffered.removeFirst().toByteString()) != true) { fail("Could not send audio"); return@synchronized }
        }
        if (commitRequested) sendCommit()
    }

    /** The proxy sends every `completed` final for a turn before `input_audio_buffer.committed`. */
    internal fun receive(event: JSONObject) = synchronized(lock) {
        if (closed || failed) return@synchronized
        when (event.optString("type")) {
            "conversation.item.input_audio_transcription.delta" -> {
                partial += event.optString("delta")
                onPartial(text())
            }
            "conversation.item.input_audio_transcription.completed" -> {
                val t = cleanFillers(event.optString("transcript"))
                if (t.isNotBlank()) segments.add(t)
                partial = ""
                onPartial(text())
            }
            "input_audio_buffer.committed" -> finished.countDown()
            "error" -> fail(event.optJSONObject("error")?.optString("message").orEmpty().ifBlank { "Speech error" })
        }
    }

    private fun fail(message: String) = synchronized(lock) {
        if (closed || failed) return@synchronized
        failed = true
        buffered.clear()
        finished.countDown()
        onError(message)
    }

    fun send(pcm: ByteArray): Boolean = synchronized(lock) {
        if (closed || failed || commitRequested) return@synchronized false
        if (!ready) { buffered.addLast(pcm.copyOf()); return@synchronized true }
        val ok = socket?.send(pcm.toByteString()) == true
        if (!ok) fail("Could not send audio")
        ok
    }

    private fun sendCommit() {
        if (socket?.send("{\"type\":\"input_audio_buffer.commit\"}") != true) fail("Could not finish the turn")
    }

    /** Ends the turn and waits for the two-pass final. Returns null when it did not arrive in time. */
    fun finish(timeoutMs: Long): String? {
        synchronized(lock) {
            if (!closed && !failed && !commitRequested) {
                commitRequested = true
                if (ready) sendCommit()
            }
        }
        val done = finished.await(timeoutMs, TimeUnit.MILLISECONDS)
        return synchronized(lock) { if (done && !failed) segments.joinToString(" ").trim() else null }
    }

    fun text(): String = synchronized(lock) {
        cleanFillers((segments + partial).filter { it.isNotBlank() }.joinToString(" "))
    }

    fun close() = synchronized(lock) {
        closed = true
        buffered.clear()
        finished.countDown()
        socket?.close(1000, null)
        socket = null
    }
}
