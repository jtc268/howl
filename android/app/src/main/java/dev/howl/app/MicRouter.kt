package dev.howl.app

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.AudioRecord

/**
 * Picks the microphone that matches the button that was pressed.
 * DJI receiver button -> the DJI USB-C receiver's own input. Phone side key -> the phone's mic.
 */
object MicRouter {
    internal fun wantsUsbInput(source: String): Boolean = source == SOURCE_DJI_RECEIVER

    fun route(context: Context, record: AudioRecord, source: String): String {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val inputs = am.getDevices(AudioManager.GET_DEVICES_INPUTS)
        val pick = if (wantsUsbInput(source)) {
            inputs.firstOrNull { it.type == AudioDeviceInfo.TYPE_USB_DEVICE || it.type == AudioDeviceInfo.TYPE_USB_HEADSET }
        } else {
            inputs.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
        }
        if (pick != null && record.setPreferredDevice(pick)) return pick.productName?.toString() ?: "mic"
        return "default mic"
    }

    const val SOURCE_SIDE_KEY = "side_key"
    const val SOURCE_DJI_RECEIVER = "dji_receiver_button"
    const val SOURCE_APP = "phone"
}
