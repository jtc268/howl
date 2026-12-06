package dev.howl.app

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * Jarvis: sends a spoken request to any OpenAI-compatible chat endpoint (a local Ollama works)
 * and returns a short answer for the reply voice. Keeps the last few turns so follow-ups work.
 */
class JarvisClient(private val settings: HowlSettings) {
    companion object {
        private val http = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(90, TimeUnit.SECONDS)
            .build()
        private const val SYSTEM = "You are Jarvis, a voice assistant. Your answer will be spoken aloud. " +
            "Answer in one to three short sentences. No lists, no Markdown, no links."
        private val history = ArrayDeque<JSONObject>()

        fun requestBody(model: String, past: List<JSONObject>, prompt: String): JSONObject {
            val messages = JSONArray().put(JSONObject().put("role", "system").put("content", SYSTEM))
            past.forEach { messages.put(it) }
            messages.put(JSONObject().put("role", "user").put("content", prompt))
            return JSONObject().put("model", model).put("messages", messages).put("stream", false)
        }

        /** Reads choices[0].message.content and drops any <think> block a reasoning model adds. */
        fun parseAnswer(raw: String): String {
            val content = JSONObject(raw).getJSONArray("choices").getJSONObject(0)
                .getJSONObject("message").optString("content")
            return content.replace(Regex("(?s)<think>.*?</think>"), "").trim()
        }

        fun forget() = synchronized(history) { history.clear() }
    }

    fun ask(prompt: String): String {
        val url = settings.assistantUrl
        if (url.isEmpty()) throw IOException("Set a Jarvis URL in Howl first.")
        val past = synchronized(history) { history.toList() }
        val req = Request.Builder().url(url)
            .apply { if (settings.assistantKey.isNotEmpty()) header("Authorization", "Bearer ${settings.assistantKey}") }
            .post(requestBody(settings.assistantModel, past, prompt).toString().toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IOException("Jarvis returned ${res.code}")
            val answer = parseAnswer(res.body?.string().orEmpty())
            if (answer.isEmpty()) throw IOException("Jarvis returned no answer")
            synchronized(history) {
                history.addLast(JSONObject().put("role", "user").put("content", prompt))
                history.addLast(JSONObject().put("role", "assistant").put("content", answer))
                while (history.size > 12) history.removeFirst()
            }
            return answer
        }
    }
}
