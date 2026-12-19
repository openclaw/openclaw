package ai.openclaw.wear

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory

internal class WearViewModelTestOwner(
  app: WearApplication,
) : ViewModelStoreOwner {
  override val viewModelStore = ViewModelStore()
  private val factory = viewModelFactory { initializer { WearViewModel(app, SavedStateHandle()) } }

  val viewModel: WearViewModel
    get() = ViewModelProvider(this, factory)[WearViewModel::class.java]
}
