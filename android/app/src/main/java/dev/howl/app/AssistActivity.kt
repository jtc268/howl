package dev.howl.app

import android.app.Activity
import android.os.Bundle

/** Invisible trampoline for phones that deliver the side key as ACTION_ASSIST instead of a session. */
class AssistActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try { DictationService.toggle(this, MicRouter.SOURCE_SIDE_KEY) } catch (_: Exception) { }
        finish()
    }
}
