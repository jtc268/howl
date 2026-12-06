package dev.howl.app

import android.content.Context

/** Input device groups that own an independent Jarvis hour. */
internal enum class JarvisDevice(val key: String, val spoken: String) {
    DJI("dji", "the DJI mic"),
    PHONE("phone", "the phone side key");

    companion object {
        /** Maps a Howl recording trigger source to its device group, or null when unknown. */
        fun fromTriggerSource(source: String?): JarvisDevice? = when (source?.trim()?.lowercase()) {
            "dji_bluetooth_button", "dji_receiver_button", "dji_double_press", "dji_mic", "dji_button", "dji" -> DJI
            "side_key", "voice_interaction_side_key", "phone_side_key", "assist_activity", "bubble", "phone" -> PHONE
            else -> null
        }

        /** Parses a device name from settings or an intent extra; null, blank or unknown means all devices. */
        fun fromExtra(raw: String?): JarvisDevice? = when (raw?.trim()?.lowercase()?.replace('-', '_')) {
            "dji", "dji_mic", "dji_button", "dji_bluetooth_button", "dji_receiver_button", "receiver" -> DJI
            "side_key", "sidekey", "phone", "phone_side_key", "voice_interaction_side_key", "bubble" -> PHONE
            else -> null
        }
    }
}

/**
 * Jarvis hour: while active, recordings from the owning device go straight to Jarvis.
 * Each device group has its own expiry. The legacy single expiry key means "all devices",
 * so an hour persisted by an older build migrates as an all-devices hour.
 */
internal class JarvisWalkieTimer(
    private val nowMs: () -> Long,
    private var loadExpiresAt: () -> Long = { 0L },
    private var saveExpiresAt: (Long) -> Unit = {},
    private var loadDeviceExpiresAt: (JarvisDevice) -> Long = { 0L },
    private var saveDeviceExpiresAt: (JarvisDevice, Long) -> Unit = { _, _ -> },
) {
    companion object {
        private const val MINUTE_MS = 60 * 1000L
        private const val HOUR_MS = 60 * MINUTE_MS
        private const val MAX_DURATION_MS = 6 * HOUR_MS
        private const val PREFS_NAME = "howl_jarvis_walkie"
        private const val KEY_EXPIRES_AT = "expires_at_ms"
        private fun deviceKey(device: JarvisDevice) = "expires_at_${device.key}_ms"

        private val WORDS = mapOf(
            "a" to 1, "an" to 1, "one" to 1, "two" to 2, "three" to 3,
            "four" to 4, "five" to 5, "six" to 6, "ten" to 10, "fifteen" to 15,
            "twenty" to 20, "thirty" to 30, "forty" to 40, "forty five" to 45, "sixty" to 60,
        )
        private val DUR = """(?:half an hour|(?:\d+|a|an|one|two|three|four|five|six|ten|fifteen|twenty|thirty|forty five|forty|sixty) (?:hours?|hrs?|minutes?|mins?))"""
        private val TARGET = """(?:(?:ask )?jarvis (?:timer|mode|session|walkie talkie(?: mode)?)|walkie talkie(?: mode)?|timer for (?:ask )?jarvis)"""
        private val startPattern = Regex(
            """^(?:(?:please|can you|could you) )?(?:(?:put on|set|start|enable|turn on) (?:a |the )?)?(?:($DUR) )?$TARGET(?: for ($DUR))?$"""
        )
        // Bare "Jarvis" needs an explicit on-verb: "turn on Jarvis", "start Jarvis for 2 hours", "Jarvis on".
        private val bareStartPattern = Regex(
            """^(?:(?:please|can you|could you) )?(?:(?:turn on|start|enable|activate) (?:($DUR) (?:of )?)?jarvis|jarvis on|turn jarvis on)(?: for ($DUR))?$"""
        )
        private val stopPattern = Regex(
            """^(?:(?:please|can you|could you) )?(?:(?:stop|cancel|end|disable|turn off) (?:the )?(?:(?:ask )?jarvis (?:timer|mode|session|walkie talkie(?: mode)?)|walkie talkie(?: mode)?)|(?:turn off|disable) jarvis|jarvis off|turn jarvis off)( (?:on |for )?(?:all devices|every device|both devices|both|everything|everywhere))?$"""
        )
        private val durExtract = Regex("""^(\d+|a|an|one|two|three|four|five|six|ten|fifteen|twenty|thirty|forty five|forty|sixty) (hour|hours|hr|hrs|minute|minutes|min|mins)$""")

        internal fun parseDurationMs(raw: String?): Long {
            if (raw.isNullOrBlank()) return HOUR_MS
            if (raw == "half an hour") return 30 * MINUTE_MS
            val m = durExtract.matchEntire(raw) ?: return HOUR_MS
            val n = m.groupValues[1].toLongOrNull() ?: WORDS[m.groupValues[1]]?.toLong() ?: 1L
            val unit = if (m.groupValues[2].startsWith("h")) HOUR_MS else MINUTE_MS
            return (n * unit).coerceIn(MINUTE_MS, MAX_DURATION_MS)
        }

        private fun describeDuration(ms: Long): String {
            val mins = (ms / MINUTE_MS).toInt()
            return when {
                mins == 60 -> "one hour"
                mins % 60 == 0 -> "${mins / 60} hours"
                else -> "$mins minutes"
            }
        }
    }

    @Volatile private var allExpiresAt = 0L
    private val deviceExpiresAt = java.util.concurrent.ConcurrentHashMap<JarvisDevice, Long>()

    init {
        reload()
    }

    fun attach(context: Context) {
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        loadExpiresAt = { prefs.getLong(KEY_EXPIRES_AT, 0L) }
        saveExpiresAt = { value -> prefs.edit().putLong(KEY_EXPIRES_AT, value).apply() }
        loadDeviceExpiresAt = { device -> prefs.getLong(deviceKey(device), 0L) }
        saveDeviceExpiresAt = { device, value -> prefs.edit().putLong(deviceKey(device), value).apply() }
        reload()
    }

    private fun sane(stored: Long): Long {
        val now = nowMs()
        return if (stored in (now + 1)..(now + MAX_DURATION_MS)) stored else 0L
    }

    private fun reload() {
        allExpiresAt = sane(loadExpiresAt())
        JarvisDevice.values().forEach { deviceExpiresAt[it] = sane(loadDeviceExpiresAt(it)) }
    }

    private fun setDevice(device: JarvisDevice, value: Long) {
        deviceExpiresAt[device] = value
        saveDeviceExpiresAt(device, value)
    }

    private fun setAll(value: Long) {
        allExpiresAt = value
        saveExpiresAt(value)
    }

    /** True when a recording from [device] should go to Jarvis. A null device only honors an all-devices hour. */
    fun isActive(device: JarvisDevice?): Boolean {
        val now = nowMs()
        if (now < allExpiresAt) return true
        return device != null && now < (deviceExpiresAt[device] ?: 0L)
    }

    fun isActiveForSource(triggerSource: String?): Boolean = isActive(JarvisDevice.fromTriggerSource(triggerSource))

    /** True when any Jarvis hour is running on any device. */
    fun isAnyActive(): Boolean = isActive(null) || JarvisDevice.values().any { isActive(it) }

    /**
     * Starts a Jarvis hour for [device], or for all devices when null. A device hour belongs only to
     * that device, so it replaces any all-devices hour; another device's own hour is untouched.
     */
    fun start(durationMs: Long = HOUR_MS, device: JarvisDevice? = null) {
        val clamped = durationMs.coerceIn(MINUTE_MS, MAX_DURATION_MS)
        val expires = nowMs() + clamped
        if (device == null) {
            setAll(expires)
        } else {
            if (allExpiresAt != 0L) setAll(0L)
            setDevice(device, expires)
        }
    }

    /** Stops the hour for [device]; null stops every device. Other devices keep any remaining all-devices time. */
    fun stop(device: JarvisDevice? = null) {
        if (device == null) {
            setAll(0L)
            JarvisDevice.values().forEach { setDevice(it, 0L) }
            return
        }
        val all = allExpiresAt
        if (nowMs() < all) {
            JarvisDevice.values().filter { it != device }.forEach { other ->
                if ((deviceExpiresAt[other] ?: 0L) < all) setDevice(other, all)
            }
            setAll(0L)
        }
        setDevice(device, 0L)
    }

    private fun where(device: JarvisDevice?) = if (device == null) "on all devices" else "on ${device.spoken}"

    /** Handles spoken start/stop commands. [device] is the input that recorded the command (null = unknown). */
    fun handle(command: String, device: JarvisDevice? = null): String? {
        val normalized = command.lowercase().replace('-', ' ').replace(",", "").trim().trimEnd('.', '?', '!')
            .replace(Regex("""\s+"""), " ")
        if (normalized.startsWith("what ") || normalized.startsWith("is ") || normalized.startsWith("how ")) return null
        (startPattern.matchEntire(normalized) ?: bareStartPattern.matchEntire(normalized))?.let { match ->
            val durStr = match.groupValues[1].ifBlank { match.groupValues[2] }.ifBlank { null }
            val durationMs = parseDurationMs(durStr)
            start(durationMs, device)
            return "Jarvis mode is on for ${describeDuration(durationMs)} ${where(device)}."
        }
        stopPattern.matchEntire(normalized)?.let { match ->
            val target = if (match.groupValues[1].isNotBlank()) null else device
            stop(target)
            return "Jarvis mode is off ${where(target)}."
        }
        return null
    }
}
