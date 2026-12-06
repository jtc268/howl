package dev.howl.app

import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.util.Log

/**
 * Makes Howl selectable as the phone's digital assistant. With Howl selected, a long press of the
 * side key (Samsung: Settings > Advanced features > Side button > Press and hold) starts dictation,
 * and the next press stops it.
 */
class HowlVoiceInteractionService : VoiceInteractionService()

class HowlVoiceInteractionSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?): VoiceInteractionSession = SideKeySession(this)
}

private class SideKeySession(private val ctx: android.content.Context) : VoiceInteractionSession(ctx) {
    override fun onCreate() {
        super.onCreate()
        setUiEnabled(false)
    }

    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        try { DictationService.toggle(ctx, MicRouter.SOURCE_SIDE_KEY) }
        catch (e: Exception) { Log.e("HowlSideKey", "could not start dictation", e) }
        // Hide at once: a visible session would block touches on the app underneath.
        hide()
    }
}
