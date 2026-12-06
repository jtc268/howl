package dev.howl.app

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** Setup screen: server addresses, permissions, and the Jarvis hour switch for each device. */
class MainActivity : Activity() {
    private lateinit var settings: HowlSettings
    private lateinit var status: TextView
    private val ink by lazy { getColor(R.color.ink) }
    private val muted by lazy { getColor(R.color.muted) }
    private val clay by lazy { getColor(R.color.clay) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        settings = HowlSettings(this)
        DictationService.jarvis.attach(this)
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(22), dp(28), dp(22), dp(40)) }
        col.addView(TextView(this).apply {
            text = "Howl"; textSize = 34f; setTextColor(ink); typeface = Typeface.create("serif", Typeface.NORMAL)
        })
        col.addView(note("Dictation and a voice assistant that run on your own Mac."))

        col.addView(header("1. Your Mac"))
        val speech = field(col, "Speech server", settings.speechUrl, "http://192.168.1.20:18770")
        val voice = field(col, "Reply voice (optional)", settings.voiceUrl, "http://192.168.1.20:18780")
        val key = field(col, "API key (VOICE_STACK_KEY)", settings.apiKey, "", secret = true)
        val vocab = field(col, "Names to listen for (comma separated)", settings.vocabulary, "Codex, Parakeet, Ava")

        col.addView(header("2. Jarvis (optional)"))
        val aUrl = field(col, "Chat endpoint (OpenAI-compatible)", settings.assistantUrl, "http://192.168.1.20:11434/v1/chat/completions")
        val aModel = field(col, "Model", settings.assistantModel, "qwen3:8b")
        val aKey = field(col, "Endpoint key (if any)", settings.assistantKey, "", secret = true)

        col.addView(button("Save") {
            settings.speechUrl = speech.text.toString(); settings.voiceUrl = voice.text.toString()
            settings.apiKey = key.text.toString(); settings.vocabulary = vocab.text.toString()
            settings.assistantUrl = aUrl.text.toString(); settings.assistantModel = aModel.text.toString()
            settings.assistantKey = aKey.text.toString()
            refresh()
        })

        col.addView(header("3. Permissions"))
        col.addView(button("Allow microphone and notifications") {
            val perms = mutableListOf(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 33) perms += Manifest.permission.POST_NOTIFICATIONS
            requestPermissions(perms.toTypedArray(), 1)
        })
        col.addView(button("Turn on Howl typing (Accessibility)") { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) })
        col.addView(button("Make Howl the digital assistant (side key)") { startActivity(Intent(Settings.ACTION_VOICE_INPUT_SETTINGS)) })

        col.addView(header("4. Jarvis hour"))
        col.addView(note("While a Jarvis hour runs on a device, what you say with that button goes to Jarvis and the answer is spoken. The other button keeps dictating. You can also say \"start Jarvis for two hours\" or \"Jarvis off\"."))
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        row.addView(button("Side key") { DictationService.jarvis.start(device = JarvisDevice.PHONE); refresh() }, weight())
        row.addView(button("DJI mic") { DictationService.jarvis.start(device = JarvisDevice.DJI); refresh() }, weight())
        row.addView(button("Stop") { DictationService.jarvis.stop(); JarvisClient.forget(); refresh() }, weight())
        col.addView(row)

        col.addView(header("Try it"))
        col.addView(button("Start or stop dictation") { DictationService.toggle(this, MicRouter.SOURCE_APP) })
        status = note("")
        col.addView(status)

        val scroll = ScrollView(this).apply { addView(col) }
        // Android 15+ draws edge to edge: keep the content clear of the status and navigation bars.
        scroll.setOnApplyWindowInsetsListener { v, insets ->
            val bars = insets.getInsets(android.view.WindowInsets.Type.systemBars())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        setContentView(scroll)
        refresh()
    }

    override fun onResume() { super.onResume(); if (::status.isInitialized) refresh() }

    private fun refresh() {
        val mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val j = DictationService.jarvis
        status.text = listOf(
            "Microphone: " + if (mic) "allowed" else "not allowed",
            "Typing: " + if (HowlAccessibilityService.isOn()) "on" else "off",
            "Speech server: " + settings.speechUrl.ifEmpty { "not set" },
            "Jarvis on side key: " + if (j.isActive(JarvisDevice.PHONE)) "on" else "off",
            "Jarvis on DJI mic: " + if (j.isActive(JarvisDevice.DJI)) "on" else "off",
        ).joinToString("\n")
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private fun weight() = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }

    private fun header(t: String) = TextView(this).apply {
        text = t; textSize = 18f; setTextColor(ink); typeface = Typeface.create("serif", Typeface.NORMAL)
        setPadding(0, dp(26), 0, dp(6))
    }

    private fun note(t: String) = TextView(this).apply { text = t; textSize = 14f; setTextColor(muted); setPadding(0, dp(4), 0, dp(4)) }

    private fun field(parent: LinearLayout, label: String, value: String, hint: String, secret: Boolean = false): EditText {
        parent.addView(TextView(this).apply { text = label; textSize = 13f; setTextColor(muted); setPadding(0, dp(10), 0, dp(2)) })
        return EditText(this).apply {
            setText(value); this.hint = hint; textSize = 15f; setTextColor(ink); setSingleLine(true)
            inputType = if (secret) InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                else InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            background = GradientDrawable().apply { setColor(getColor(R.color.card)); cornerRadius = dp(10).toFloat(); setStroke(dp(1), 0x22000000) }
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }.also { parent.addView(it) }
    }

    private fun button(t: String, onClick: (View) -> Unit) = Button(this).apply {
        text = t; isAllCaps = false; setTextColor(getColor(R.color.paper)); textSize = 15f
        background = GradientDrawable().apply { setColor(clay); cornerRadius = dp(22).toFloat() }
        gravity = Gravity.CENTER
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) }
        setOnClickListener(onClick)
    }
}
