---
summary: "Send messages later or have Apple Intelligence answer them on the device while the iPhone or iPad is offline"
read_when:
  - You want to use the iOS app without a connection
  - You want an answer on the iPhone while the Gateway is unreachable
title: "Offline chat on iPhone and iPad"
---

The [iOS app](/platforms/ios) keeps working in chats you opened before when it loses the connection to the Gateway.
Each chat keeps its newest 200 messages for reading offline. Scroll up while connected to load older ones.

## Send later

Messages you send while disconnected wait above the message box, marked **Queued**. When more than one is waiting, tap
the stack to see them all. The app holds up to 50 per Gateway, sends them in order on
reconnect, and stops trying after 48 hours. **Forget** and **Reset Onboarding** clear the queue and the offline cache.

## Answer on the device

Apple Intelligence can answer a queued text message on the iPhone or iPad. This is off by default.

1. Turn on **Settings → Chat → Answer on this iPhone**.
2. While you are offline, tap **Answer on this iPhone** next to a queued message.

A finished answer is marked **Answered on this iPhone** and takes the message out of the queue. The question and answer
stay on the device: the app does not send them to the Gateway, your agent, or your other devices, even after you
reconnect. Follow-up questions to the agent do not include them. Text you copy or quote from them into a message is sent
with that message.

The message stays queued for your agent when:

- you tap **Stop**, the app closes, or the answer fails
- the message asks for an action, your own data, or live information, shown as **Needs** and the agent's name.
  A message with three or more requests usually waits too
- Apple Intelligence declines the message or does not support its language

To send an answered question to your agent, hold the answer and choose **Ask** (agent name) **Instead**. This removes the
local answer. **Delete** removes both.

### Limits

- Requires a device with [Apple Intelligence](https://support.apple.com/en-us/121115) turned on and its model downloaded.
  The setting is hidden on other devices.
- Text only. Messages with attachments, slash commands, and the first message of a chat wait for the Gateway.
- The model is small. It can get facts and arithmetic wrong, and it does not know recent events.
- Before it answers, it sorts out messages that need your agent. It can get this wrong and answer one of them. Use **Ask**
  (agent name) **Instead** to send that message to your agent.
- In a long chat it reads only the newest messages, and the answer says **from part of the chat**.

## Related

- [iOS app](/platforms/ios)
- [Apple Foundation Models on a Mac Gateway](/plugins/apple-fm)
