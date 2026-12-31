package ai.openclaw.app.gateway

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.util.Log

/**
 * Reports newly available app-visible networks, including private LANs without internet validation,
 * and default-network switches between networks that were already attached.
 * Sessions own desired-connection, auth-pause, and readiness decisions. This process-lifetime
 * callback uses the application context, like its owning NodeRuntime.
 */
internal class NetworkMonitor(
  context: Context,
  private val onAvailabilityChanged: (Boolean) -> Unit,
) {
  private val logTag = "OpenClaw/NetworkMonitor"

  private val callback =
    object : ConnectivityManager.NetworkCallback() {
      private val attached = mutableSetOf<Network>()

      override fun onAvailable(network: Network) {
        attached.add(network)
        notifyAvailability(true)
      }

      override fun onLost(network: Network) {
        if (attached.remove(network) && attached.isEmpty()) notifyAvailability(false)
      }
    }

  private val defaultCallback =
    object : ConnectivityManager.NetworkCallback() {
      private var current: Network? = null

      override fun onAvailable(network: Network) {
        val previous = current
        current = network
        if (previous != null && previous != network) notifyAvailability(true)
      }
    }

  init {
    try {
      // Registration delivers existing networks too; session readiness guards make that harmless.
      context.getSystemService(ConnectivityManager::class.java)?.run {
        registerNetworkCallback(gatewayNetworkRequest(), callback)
        registerDefaultNetworkCallback(defaultCallback)
      }
    } catch (err: Throwable) {
      Log.w(logTag, "network callback registration failed: ${err.message ?: err::class.java.simpleName}")
    }
  }

  private fun notifyAvailability(available: Boolean) {
    try {
      onAvailabilityChanged(available)
    } catch (err: Throwable) {
      Log.w(logTag, "network callback threw: ${err.message ?: err::class.java.simpleName}")
    }
  }
}

/** Include VPNs without dropping the request's normal trusted, unrestricted, app-visible defaults. */
internal fun gatewayNetworkRequest(): NetworkRequest =
  NetworkRequest
    .Builder()
    .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
    .build()
