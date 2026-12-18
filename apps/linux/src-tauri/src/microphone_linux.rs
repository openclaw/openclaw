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

pub(crate) fn show_access(
    parent: Option<&gtk::Window>,
    choices: Result<Vec<(String, String)>, String>,
    forget: impl Fn(&str) -> Result<(), String> + 'static,
) {
    let dialog = gtk::MessageDialog::builder()
        .title("Microphone access")
        .text("Remembered microphone access")
        .modal(true)
        .destroy_with_parent(true)
        .build();
    dialog.set_transient_for(parent);
    let gateways = gtk::ComboBoxText::new();
    match choices {
        Ok(choices) if !choices.is_empty() => {
            dialog.set_secondary_text(Some(
                "Forget access for one Gateway on this computer. Restart OpenClaw to clear temporary access in open windows.",
            ));
            if choices.len() > 1 {
                gateways.append(None, "Choose a Gateway…");
            }
            for (key, label) in choices {
                gateways.append(Some(&key), &label);
            }
            gateways.set_active(Some(0));
            gateways.set_margin_start(20);
            gateways.set_margin_end(20);
            gateways.set_margin_bottom(16);
            dialog.content_area().add(&gateways);
            dialog.add_button("Cancel", gtk::ResponseType::Cancel);
            let button = dialog.add_button("Forget microphone access", gtk::ResponseType::Accept);
            button.set_sensitive(gateways.active_id().is_some());
            gateways
                .connect_changed(move |combo| button.set_sensitive(combo.active_id().is_some()));
        }
        result => {
            let text = result
                .err()
                .unwrap_or_else(|| "No Gateways have remembered access on this computer.".into());
            dialog.set_secondary_text(Some(&text));
            dialog.add_button("Close", gtk::ResponseType::Cancel);
        }
    }
    dialog.set_default_response(gtk::ResponseType::Cancel);
    dialog.connect_response(move |dialog, response| {
        if response == gtk::ResponseType::Accept {
            if let Some(key) = gateways.active_id() {
                if let Err(error) = forget(&key) {
                    dialog.set_secondary_text(Some(&format!("Could not forget access. {error}")));
                    return;
                }
            }
        }
        // SAFETY: This is the last use of the dialog. Closing it would emit another response.
        unsafe { dialog.destroy() };
    });
    dialog.show_all();
    dialog.present();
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

        #[derive(Clone, Copy, Debug)]
        enum Prompt {
            NoneExpected,
            Answer(gtk::ResponseType),
            SwitchGateway,
            SaveFails,
        }
        use Prompt::{Answer, NoneExpected, SaveFails, SwitchGateway};

        let saved = Rc::new(RefCell::new(None::<String>));
        for (video, gateway, answer, expected) in [
            (false, Some("studio"), Answer(Accept), "allowed:audio"),
            (false, Some("studio"), Answer(Cancel), "NotAllowedError"),
            (false, Some("studio"), SwitchGateway, "NotAllowedError"),
            (false, Some("studio"), SaveFails, "NotAllowedError"),
            (false, Some("studio"), Answer(Yes), "allowed:audio"),
            (false, Some("studio"), NoneExpected, "allowed:audio"),
            (false, Some("home"), Answer(Cancel), "NotAllowedError"),
            (true, Some("studio"), NoneExpected, "NotAllowedError"),
            (false, None, NoneExpected, "NotAllowedError"),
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
            let current = Rc::new(Cell::new(gateway));
            let admitted = current.clone();
            let read = saved.clone();
            let write = saved.clone();
            install(
                &view,
                move |url| {
                    let gateway = admitted
                        .get()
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
                    if matches!(answer, SaveFails) {
                        return Err("vault unavailable".into());
                    }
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
            let error_shown = Rc::new(Cell::new(false));
            let reported = error_shown.clone();
            let responder = gtk::glib::timeout_add_local(Duration::from_millis(100), move || {
                for window in gtk::Window::list_toplevels() {
                    if let Ok(dialog) = window.downcast::<gtk::MessageDialog>() {
                        if dialog.title().as_deref() == Some("Microphone access") {
                            if seen.replace(true) {
                                reported.set(
                                    dialog
                                        .secondary_text()
                                        .is_some_and(|text| text.contains("vault unavailable")),
                                );
                                dialog.response(Cancel);
                                continue;
                            }
                            let observed = observed.clone();
                            dialog.connect_delete_event(move |_, _| {
                                observed.set(observed.get() + 1);
                                gtk::glib::Propagation::Proceed
                            });
                            match answer {
                                SwitchGateway => {
                                    current.set(Some("home"));
                                    dialog.response(Yes);
                                }
                                SaveFails => dialog.response(Yes),
                                Answer(response) => dialog.response(response),
                                NoneExpected => dialog.response(Cancel),
                            }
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
            assert_eq!(
                outcome.borrow().as_deref(),
                Some(expected),
                "{gateway:?} {answer:?}"
            );
            assert_eq!(prompted.get(), !matches!(answer, NoneExpected));
            if matches!(answer, SwitchGateway | SaveFails) {
                assert!(saved.borrow().is_none());
            }
            assert_eq!(error_shown.get(), matches!(answer, SaveFails));
            assert_eq!(
                delete_events.get(),
                0,
                "permission response triggered another GTK delete event"
            );
        }
    }
}
