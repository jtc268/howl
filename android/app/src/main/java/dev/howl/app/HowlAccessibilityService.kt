package dev.howl.app

import android.accessibilityservice.AccessibilityService
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * Two jobs:
 *  1. Type the transcript into whatever text field has focus, at the cursor.
 *  2. Treat the DJI Mic USB-C receiver's button (it reports as a volume-up key) as the dictation button.
 */
class HowlAccessibilityService : AccessibilityService() {
    companion object {
        private const val TAG = "HowlA11y"
        // DJI Mic Mini USB-C receiver, as seen by Android's input system.
        const val DJI_RECEIVER_VENDOR = 0x2ca3
        const val DJI_RECEIVER_PRODUCT = 0x4011

        @Volatile private var instance: HowlAccessibilityService? = null

        fun isOn() = instance != null

        /** Returns false when there is no focused editable field; the caller then uses the clipboard. */
        fun insert(text: String): Boolean = instance?.insertAtCursor(text) ?: false

        /** New text at the cursor, with a space before it when it would otherwise touch a word. */
        fun splice(existing: String, selStart: Int, selEnd: Int, text: String): Pair<String, Int> {
            if (existing.isEmpty()) return text to text.length
            val ok = selStart in 0..existing.length && selEnd in selStart..existing.length
            val start = if (ok) selStart else existing.length
            val end = if (ok) selEnd else existing.length
            val before = existing.substring(0, start)
            val after = existing.substring(end)
            val lead = if (before.isNotEmpty() && !before.last().isWhitespace()) " " else ""
            val trail = if (after.isNotEmpty() && !after.first().isWhitespace()) " " else ""
            val merged = before + lead + text + trail + after
            return merged to (before.length + lead.length + text.length)
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit

    override fun onKeyEvent(event: KeyEvent): Boolean {
        val device = event.device ?: return super.onKeyEvent(event)
        val isDji = device.vendorId == DJI_RECEIVER_VENDOR && device.productId == DJI_RECEIVER_PRODUCT
        if (!isDji || event.keyCode != KeyEvent.KEYCODE_VOLUME_UP) return super.onKeyEvent(event)
        if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
            try { DictationService.toggle(this, MicRouter.SOURCE_DJI_RECEIVER) }
            catch (e: RuntimeException) { Log.e(TAG, "DJI button", e) }
        }
        return true
    }

    private fun focused(): AccessibilityNodeInfo? {
        try {
            for (w in windows) {
                val node = w.root?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: continue
                if (node.isEditable) return node
            }
        } catch (_: Exception) { }
        return rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.takeIf { it.isEditable }
    }

    private fun insertAtCursor(text: String): Boolean {
        // Android 13+: commit through the accessibility input method, like a keyboard would.
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                val conn = inputMethod?.currentInputConnection
                if (conn != null) { conn.commitText(text, 1, null); return true }
            } catch (e: Exception) { Log.w(TAG, "commitText: ${e.message}") }
        }
        val node = focused() ?: return false
        // A field showing only its hint reports the hint as text; treat it as empty.
        val raw = node.text?.toString().orEmpty()
        val existing = if (node.isShowingHintText) "" else raw
        val (merged, cursor) = splice(existing, node.textSelectionStart, node.textSelectionEnd, text)
        val ok = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, merged)
        })
        if (ok) node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, cursor)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, cursor)
        })
        return ok
    }
}
