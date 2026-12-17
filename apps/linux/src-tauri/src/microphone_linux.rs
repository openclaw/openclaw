//! Dashboard microphone consent belongs to the native WebKit permission request.
use gtk::prelude::*;
use std::{cell::RefCell, rc::Rc};
use tauri::Url;
use webkit2gtk::{PermissionRequestExt, SettingsExt, UserMediaPermissionRequestExt, WebViewExt};

pub(crate) enum Consent {
    Ask {
        gateway: String,
        key: Option<String>,
    },
    Allow,
}

pub fn install(
    view: &webkit2gtk::WebView,
    admit: impl Fn(&Url) -> Option<Consent> + 'static,
    remember: impl Fn(&str) -> Result<(), String> + 'static,
) {
    if let Some(settings) = WebViewExt::settings(view) {
        settings.set_enable_media_stream(true);
        settings.set_enable_webrtc(true);
    }
    let pending: Rc<RefCell<Option<gtk::MessageDialog>>> = Rc::default();
    let admit = Rc::new(admit);
    let remember = Rc::new(remember);
    let active = pending.clone();
    view.connect_permission_request(move |view, request| {
        let Some(media) = request.downcast_ref::<webkit2gtk::UserMediaPermissionRequest>() else {
            return false;
        };
        // The Rust wrapper omits this getter, available since WebKitGTK 2.34.
        let display = unsafe {
            webkit2gtk::ffi::webkit_user_media_permission_is_for_display_device(media.as_ptr()) != 0
        };
        let origin = view.uri().and_then(|uri| Url::parse(&uri).ok());
        let Some(origin) = origin.filter(|_| {
            media.is_for_audio_device()
                && !media.is_for_video_device()
                && !display
                && active.borrow().is_none()
        }) else {
            request.deny();
            return true;
        };
        let Some(parent) = view
            .toplevel()
            .and_then(|widget| widget.downcast::<gtk::Window>().ok())
        else {
            request.deny();
            return true;
        };
        let Some(consent) = admit(&origin) else {
            request.deny();
            return true;
        };
        let Consent::Ask { gateway, key } = consent else {
            request.allow();
            return true;
        };
        let dialog = gtk::MessageDialog::builder()
            .title("Microphone access")
            .transient_for(&parent)
            .modal(true)
            .destroy_with_parent(true)
            .message_type(gtk::MessageType::Question)
            .text("Allow microphone access?")
            .secondary_text(format!(
                "{gateway} wants to use your microphone for voice input."
            ))
            .build();
        dialog.add_buttons(&[
            ("Deny", gtk::ResponseType::Cancel),
            ("Allow for Now", gtk::ResponseType::Accept),
        ]);
        if key.is_some() {
            dialog.add_button("Always Allow", gtk::ResponseType::Yes);
        }
        dialog.set_default_response(gtk::ResponseType::Cancel);
        let request = request.clone();
        let weak_view = view.downgrade();
        let pending = active.clone();
        let admit = admit.clone();
        let remember = remember.clone();
        dialog.connect_response(move |dialog, response| {
            let consent = weak_view
                .upgrade()
                .filter(|_| matches!(response, gtk::ResponseType::Accept | gtk::ResponseType::Yes))
                .and_then(|view| view.uri())
                .and_then(|uri| Url::parse(&uri).ok())
                .filter(|url| *url == origin)
                .and_then(|url| admit(&url));
            match (response, consent) {
                (gtk::ResponseType::Accept, Some(_)) => request.allow(),
                (gtk::ResponseType::Yes, Some(Consent::Allow)) => request.allow(),
                (
                    gtk::ResponseType::Yes,
                    Some(Consent::Ask {
                        key: Some(current), ..
                    }),
                ) if key.as_ref() == Some(&current) => {
                    if let Err(error) = remember(&current) {
                        dialog.set_secondary_text(Some(&format!(
                            "Could not remember access for {gateway}. {error}"
                        )));
                        return;
                    }
                    request.allow();
                }
                _ => request.deny(),
            }
            pending.borrow_mut().take();
            // SAFETY: The pending owner released the dialog, and no code queries it
            // after destruction. Closing would emit another GTK response.
            unsafe { dialog.destroy() };
        });
        *active.borrow_mut() = Some(dialog.clone());
        dialog.show_all();
        true
    });
    let navigating = pending.clone();
    view.connect_load_changed(move |_, event| {
        if event == webkit2gtk::LoadEvent::Started {
            let dialog = navigating.borrow_mut().take();
            if let Some(dialog) = dialog {
                dialog.response(gtk::ResponseType::Cancel);
            }
        }
    });
    view.connect_destroy(move |_| {
        let dialog = pending.borrow_mut().take();
        if let Some(dialog) = dialog {
            dialog.response(gtk::ResponseType::Cancel);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::Cell,
        time::{Duration, Instant},
    };
    use webkit2gtk::{SettingsExt, UserContentManagerExt};

    // Run explicitly with a display and --test-threads=1. WebKit supplies synthetic
    // capture devices, so accepting these prompts never records a real microphone.
    #[test]
    #[ignore = "requires a Linux display and WebKit media support"]
    fn webkit_microphone_consent() {
        gtk::init().expect("GTK display");
        use gtk::ResponseType::{Accept, Cancel, Yes};
        let saved = Rc::new(RefCell::new(None::<String>));
        for (video, gateway, answer, expected) in [
            (false, Some("studio"), Some(Accept), "allowed:audio"),
            (false, Some("studio"), Some(Cancel), "NotAllowedError"),
            (false, Some("studio"), Some(Yes), "allowed:audio"),
            (false, Some("studio"), None, "allowed:audio"),
            (false, Some("home"), Some(Cancel), "NotAllowedError"),
            (true, Some("studio"), None, "NotAllowedError"),
            (false, None, None, "NotAllowedError"),
        ] {
            let outcome = Rc::new(RefCell::new(None));
            let manager = webkit2gtk::UserContentManager::new();
            manager.register_script_message_handler("result");
            let result = outcome.clone();
            manager.connect_script_message_received(Some("result"), move |_, value| {
                *result.borrow_mut() = Some(value.js_value().unwrap().to_string());
            });
            let view = webkit2gtk::WebView::with_user_content_manager(&manager);
            let settings = WebViewExt::settings(&view).unwrap();
            settings.set_enable_mock_capture_devices(true);
            let read = saved.clone();
            let write = saved.clone();
            install(
                &view,
                move |url| {
                    let gateway = gateway
                        .filter(|_| url.origin().ascii_serialization() == "http://localhost")?;
                    Some(if read.borrow().as_deref() == Some(gateway) {
                        Consent::Allow
                    } else {
                        Consent::Ask {
                            gateway: gateway.into(),
                            key: Some(gateway.into()),
                        }
                    })
                },
                move |key| {
                    *write.borrow_mut() = Some(key.to_owned());
                    Ok(())
                },
            );
            let window = gtk::Window::new(gtk::WindowType::Toplevel);
            window.set_title("Microphone consent regression");
            window.add(&view);
            window.show_all();
            let prompted = Rc::new(Cell::new(false));
            let seen = prompted.clone();
            let delete_events = Rc::new(Cell::new(0));
            let observed = delete_events.clone();
            let responder = gtk::glib::timeout_add_local(Duration::from_millis(100), move || {
                for window in gtk::Window::list_toplevels() {
                    if let Ok(dialog) = window.downcast::<gtk::MessageDialog>() {
                        if dialog.title().as_deref() == Some("Microphone access") {
                            seen.set(true);
                            let observed = observed.clone();
                            dialog.connect_delete_event(move |_, _| {
                                observed.set(observed.get() + 1);
                                gtk::glib::Propagation::Proceed
                            });
                            dialog.response(answer.unwrap_or(Cancel));
                        }
                    }
                }
                gtk::glib::ControlFlow::Continue
            });
            view.load_html(
                &format!(
                    r#"<script>
                navigator.mediaDevices.getUserMedia({{audio:true,video:{video}}})
                .then(stream => {{
                    const result = 'allowed:' + stream.getTracks().map(t => t.kind).join(',');
                    stream.getTracks().forEach(t => t.stop());
                    window.webkit.messageHandlers.result.postMessage(result);
                }}).catch(error => window.webkit.messageHandlers.result.postMessage(error.name));
            </script>"#
                ),
                Some("http://localhost/"),
            );
            let deadline = Instant::now() + Duration::from_secs(20);
            while outcome.borrow().is_none() && Instant::now() < deadline {
                gtk::glib::MainContext::default().iteration(false);
                std::thread::sleep(Duration::from_millis(10));
            }
            responder.remove();
            window.close();
            assert_eq!(outcome.borrow().as_deref(), Some(expected));
            assert_eq!(prompted.get(), answer.is_some());
            assert_eq!(
                delete_events.get(),
                0,
                "permission response triggered another GTK delete event"
            );
        }
    }
}
