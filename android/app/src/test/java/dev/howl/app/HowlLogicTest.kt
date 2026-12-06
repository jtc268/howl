package dev.howl.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HowlLogicTest {
    @Test
    fun streamUrlFromServerAddress() {
        assertEquals("ws://10.0.0.5:18770/v1/audio/transcriptions/realtime", HowlSettings.streamUrlFor("http://10.0.0.5:18770/"))
        assertEquals("wss://speech.example.com/v1/audio/transcriptions/realtime", HowlSettings.streamUrlFor("https://speech.example.com"))
        assertEquals("ws://mac.local:18770/v1/audio/transcriptions/realtime", HowlSettings.streamUrlFor("mac.local:18770"))
        assertNull(HowlSettings.streamUrlFor("  "))
    }

    @Test
    fun fillersDropButWordsStay() {
        assertEquals("so the umbrella is here", StreamClient.cleanFillers("um so the umbrella uh is here"))
    }

    @Test
    fun streamKeepsFinalsInOrder() {
        val c = StreamClient("ws://unused", "", emptyList())
        c.receive(JSONObject().put("type", "conversation.item.input_audio_transcription.delta").put("delta", "hel"))
        assertEquals("hel", c.text())
        c.receive(JSONObject().put("type", "conversation.item.input_audio_transcription.completed").put("transcript", "Hello Codex."))
        c.receive(JSONObject().put("type", "conversation.item.input_audio_transcription.completed").put("transcript", "Second turn."))
        assertEquals("Hello Codex. Second turn.", c.text())
    }

    @Test
    fun spliceAtCursorAddsSpaces() {
        assertEquals("hello world" to 11, HowlAccessibilityService.splice("", 0, 0, "hello world"))
        assertEquals("Dear Ava, thanks" to 16, HowlAccessibilityService.splice("Dear Ava,", 9, 9, "thanks"))
        assertEquals("one two three" to 7, HowlAccessibilityService.splice("one three", 3, 3, "two"))
        assertEquals("abc xyz" to 7, HowlAccessibilityService.splice("abc", -1, -1, "xyz"))
    }

    @Test
    fun jarvisRequestAndAnswer() {
        val body = JarvisClient.requestBody("qwen3:8b", emptyList(), "What time is sunset?")
        assertEquals("qwen3:8b", body.getString("model"))
        assertEquals("user", body.getJSONArray("messages").getJSONObject(1).getString("role"))
        val raw = """{"choices":[{"message":{"role":"assistant","content":"<think>hm</think> Sunset is at 4:31."}}]}"""
        assertEquals("Sunset is at 4:31.", JarvisClient.parseAnswer(raw))
    }

    @Test
    fun buttonsMapToTheirOwnJarvisHour() {
        var now = 0L
        val t = JarvisWalkieTimer({ now })
        t.handle("start Jarvis for two hours", JarvisDevice.fromTriggerSource(MicRouter.SOURCE_DJI_RECEIVER))
        assertTrue(t.isActive(JarvisDevice.DJI))
        assertEquals(false, t.isActive(JarvisDevice.fromTriggerSource(MicRouter.SOURCE_SIDE_KEY)))
        assertTrue(MicRouter.wantsUsbInput(MicRouter.SOURCE_DJI_RECEIVER))
    }

    @Test
    fun wavHeader() {
        val w = Wav.wrap(ByteArray(3200), 16000)
        assertEquals(3244, w.size)
        assertEquals("RIFF", String(w, 0, 4))
        assertEquals("WAVE", String(w, 8, 4))
    }
}
