package ai.openclaw.app.gateway

import ai.openclaw.wear.shared.OperationTimeout
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

internal fun OkHttpClient.forOperation(owner: OperationTimeout): OkHttpClient {
  val connect = OperationTimeout.HttpConnect.overrideMs ?: owner.overrideMs
  val read = OperationTimeout.HttpRead.overrideMs ?: owner.overrideMs
  val write = OperationTimeout.HttpWrite.overrideMs ?: owner.overrideMs
  if (connect == null && read == null && write == null) return this
  return newBuilder()
    .apply {
      if (connect != null && this@forOperation.connectTimeoutMillis != 0) connectTimeout(connect, TimeUnit.MILLISECONDS)
      if (read != null && this@forOperation.readTimeoutMillis != 0) readTimeout(read, TimeUnit.MILLISECONDS)
      if (write != null && this@forOperation.writeTimeoutMillis != 0) writeTimeout(write, TimeUnit.MILLISECONDS)
    }.build()
}
