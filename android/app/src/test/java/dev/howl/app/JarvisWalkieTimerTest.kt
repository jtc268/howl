package dev.howl.app

import org.junit.Assert.*
import org.junit.Test

class JarvisWalkieTimerTest {
    @Test
    fun timerCanStartExpireAndBeCanceled() {
        var now = 100L
        var saved = 0L
        val timer = JarvisWalkieTimer({ now }, { saved }, { saved = it })
        assertFalse(timer.isActive(null))
        assertNull(timer.handle("What is a Jarvis timer?"))
        assertNull(timer.handle("Is walkie talkie mode on?"))
        assertNotNull(timer.handle("Put on a one-hour Jarvis timer."))
        assertEquals(100L + 3_600_000L, saved)
        now += 3_599_999
        assertTrue(timer.isActive(null))
        now++
        assertFalse(timer.isActive(null))
        assertNotNull(timer.handle("Put on a one-hour timer for Ask Jarvis."))
        assertTrue(timer.isActive(null))
        assertNotNull(timer.handle("Cancel the Jarvis timer."))
        assertFalse(timer.isActive(null))
        assertEquals(0L, saved)
    }

    @Test
    fun flexiblePhrasesAndDurationsWork() {
        var now = 1_000L
        val timer = JarvisWalkieTimer({ now })
        assertEquals("Jarvis mode is on for one hour on all devices.", timer.handle("Start walkie talkie mode"))
        assertTrue(timer.isActive(null))
        assertEquals("Jarvis mode is off on all devices.", timer.handle("Turn off walkie talkie mode"))
        assertFalse(timer.isActive(null))
        assertEquals("Jarvis mode is on for 30 minutes on all devices.", timer.handle("Turn on Jarvis mode for 30 minutes"))
        now += 29 * 60_000L
        assertTrue(timer.isActive(null))
        now += 60_000L
        assertFalse(timer.isActive(null))
        assertEquals("Jarvis mode is on for 2 hours on all devices.", timer.handle("Put on walkie talkie mode for 2 hours"))
        assertTrue(timer.isActive(null))
    }

    @Test
    fun djiHourOnlyAppliesToDjiRecordings() {
        val now = 1_000L
        val timer = JarvisWalkieTimer({ now })
        assertEquals("Jarvis mode is on for one hour on the DJI mic.",
            timer.handle("Start Jarvis mode", JarvisDevice.DJI))
        assertTrue(timer.isActiveForSource("dji_bluetooth_button"))
        assertTrue(timer.isActiveForSource("dji_receiver_button"))
        assertFalse(timer.isActiveForSource("voice_interaction_side_key"))
        assertFalse(timer.isActiveForSource("side_key"))
        assertFalse(timer.isActiveForSource("bubble"))
        assertFalse(timer.isActiveForSource("wear_os_watch"))
        assertTrue(timer.isAnyActive())
    }

    @Test
    fun sideKeyHourOnlyAppliesToPhoneAndBothCanRunIndependently() {
        var now = 1_000L
        val timer = JarvisWalkieTimer({ now })
        assertEquals("Jarvis mode is on for one hour on the phone side key.",
            timer.handle("Jarvis mode", JarvisDevice.PHONE))
        assertTrue(timer.isActiveForSource("voice_interaction_side_key"))
        assertFalse(timer.isActiveForSource("dji_bluetooth_button"))
        now += 30 * 60_000L
        timer.handle("Turn on Jarvis mode for 2 hours", JarvisDevice.DJI)
        assertTrue(timer.isActive(JarvisDevice.DJI))
        assertTrue(timer.isActive(JarvisDevice.PHONE))
        assertEquals("Jarvis mode is off on the DJI mic.", timer.handle("Stop Jarvis mode", JarvisDevice.DJI))
        assertFalse(timer.isActive(JarvisDevice.DJI))
        assertTrue(timer.isActive(JarvisDevice.PHONE))
        now += 30 * 60_000L
        assertFalse(timer.isActive(JarvisDevice.PHONE))
    }

    @Test
    fun stopWithoutDeviceOrForAllDevicesStopsEverything() {
        val timer = JarvisWalkieTimer({ 1_000L })
        timer.start(device = JarvisDevice.DJI)
        timer.start(device = JarvisDevice.PHONE)
        assertEquals("Jarvis mode is off on all devices.", timer.handle("Stop Jarvis mode"))
        assertFalse(timer.isAnyActive())
        timer.start(device = JarvisDevice.DJI)
        timer.start(device = JarvisDevice.PHONE)
        assertEquals("Jarvis mode is off on all devices.",
            timer.handle("Stop Jarvis mode on all devices", JarvisDevice.DJI))
        assertFalse(timer.isAnyActive())
        timer.start(device = JarvisDevice.PHONE)
        assertNotNull(timer.handle("turn off jarvis mode everywhere", JarvisDevice.DJI))
        assertFalse(timer.isAnyActive())
    }

    @Test
    fun stoppingOneDeviceDuringAllDevicesHourKeepsTheOther() {
        var now = 1_000L
        var all = 0L
        val perDevice = mutableMapOf<JarvisDevice, Long>()
        val timer = JarvisWalkieTimer({ now }, { all }, { all = it }, { perDevice[it] ?: 0L }, { d, v -> perDevice[d] = v })
        timer.start()
        timer.handle("Stop Jarvis mode", JarvisDevice.DJI)
        assertFalse(timer.isActive(JarvisDevice.DJI))
        assertTrue(timer.isActive(JarvisDevice.PHONE))
        assertEquals(0L, all)
        assertEquals(1_000L + 3_600_000L, perDevice[JarvisDevice.PHONE])
        now += 3_600_000L
        assertFalse(timer.isActive(JarvisDevice.PHONE))
    }

    @Test
    fun persistedExpiriesSurviveRestartAndLegacyKeyMeansAllDevices() {
        val now = 10_000L
        val legacyAll = now + 20 * 60_000L
        val restored = JarvisWalkieTimer({ now }, { legacyAll }, {}, { 0L }, { _, _ -> })
        assertTrue(restored.isActiveForSource("dji_bluetooth_button"))
        assertTrue(restored.isActiveForSource("voice_interaction_side_key"))
        val djiOnly = JarvisWalkieTimer({ now }, { 0L }, {},
            { if (it == JarvisDevice.DJI) now + 60_000L else 0L }, { _, _ -> })
        assertTrue(djiOnly.isActive(JarvisDevice.DJI))
        assertFalse(djiOnly.isActive(JarvisDevice.PHONE))
        val expired = JarvisWalkieTimer({ now }, { now - 1 }, {}, { now - 1 }, { _, _ -> })
        assertFalse(expired.isAnyActive())
    }

    @Test
    fun broadcastExtraMapping() {
        assertNull(JarvisDevice.fromExtra(null))
        assertNull(JarvisDevice.fromExtra(""))
        assertNull(JarvisDevice.fromExtra("all"))
        assertEquals(JarvisDevice.DJI, JarvisDevice.fromExtra("dji"))
        assertEquals(JarvisDevice.PHONE, JarvisDevice.fromExtra("side_key"))
        assertEquals(JarvisDevice.PHONE, JarvisDevice.fromExtra("side-key"))
    }
    @Test
    fun sessionAndBareJarvisPhrasesStartTheRecordingDevicesHour() {
        val now = 1_000L
        val timer = JarvisWalkieTimer({ now })
        assertEquals("Jarvis mode is on for one hour on the DJI mic.",
            timer.handle("start a one-hour Jarvis session.", JarvisDevice.DJI))
        assertTrue(timer.isActiveForSource("dji_bluetooth_button"))
        assertFalse(timer.isActiveForSource("side_key"))
        assertFalse(timer.isActiveForSource("voice_interaction_side_key"))
        for (phrase in listOf("one hour Jarvis session", "Jarvis session", "Start a Jarvis session for 2 hours",
                "Jarvis on", "Jarvis, on.", "turn on Jarvis", "Turn Jarvis on", "start Jarvis for 2 hours",
                "Turn on Jarvis for 30 minutes", "start an hour of Jarvis", "Please enable Jarvis")) {
            assertNotNull(phrase, timer.handle(phrase, JarvisDevice.DJI))
        }
        assertEquals("Jarvis mode is on for 2 hours on the DJI mic.", timer.handle("start Jarvis for 2 hours", JarvisDevice.DJI))
        assertFalse(timer.isActive(JarvisDevice.PHONE))
        for (phrase in listOf("Jarvis", "start Jarvis call", "what is a Jarvis session", "Jarvis on the TV", "start a session")) {
            assertNull(phrase, timer.handle(phrase, JarvisDevice.DJI))
        }
        assertEquals("Jarvis mode is off on the DJI mic.", timer.handle("End the Jarvis session", JarvisDevice.DJI))
        timer.start(device = JarvisDevice.DJI)
        assertNotNull(timer.handle("Jarvis off", JarvisDevice.DJI))
        assertFalse(timer.isAnyActive())
    }

    @Test
    fun deviceHourReplacesAnAllDevicesHour() {
        var now = 1_000L
        var all = 0L
        val perDevice = mutableMapOf<JarvisDevice, Long>()
        val timer = JarvisWalkieTimer({ now }, { all }, { all = it }, { perDevice[it] ?: 0L }, { d, v -> perDevice[d] = v })
        timer.start()
        assertTrue(timer.isActiveForSource("side_key"))
        timer.start(30 * 60_000L, JarvisDevice.DJI)
        assertEquals(0L, all)
        assertTrue(timer.isActiveForSource("dji_bluetooth_button"))
        assertFalse(timer.isActiveForSource("side_key"))
        assertFalse(timer.isActiveForSource("bubble"))
    }

    @Test
    fun triggerSourcesMapToExactlyOneDeviceOrNone() {
        for (s in listOf("dji_bluetooth_button", "dji_receiver_button", "dji_double_press", "dji"))
            assertEquals(s, JarvisDevice.DJI, JarvisDevice.fromTriggerSource(s))
        for (s in listOf("side_key", "voice_interaction_side_key", "assist_activity", "bubble", "phone_side_key"))
            assertEquals(s, JarvisDevice.PHONE, JarvisDevice.fromTriggerSource(s))
        for (s in listOf(null, "", "unknown", "headset_button", "wear_os_watch", "galaxy_watch_accessory", "watch"))
            assertNull(s, JarvisDevice.fromTriggerSource(s))
    }
}
