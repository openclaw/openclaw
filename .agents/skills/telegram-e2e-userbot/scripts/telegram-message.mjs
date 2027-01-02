import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";

export function photoFile(path) {
  const file = realpathSync.native(path.startsWith("~/") ? homedir() + path.slice(1) : path);
  if (!statSync(file).isFile()) {
    throw new Error("Expected a photo file");
  }
  return file;
}

function formattedText(text, username) {
  const entities = [];
  if (username) {
    // The released matcher also folds Turkish dotted and dotless I, and
    // recognizes Unicode whitespace plus the four ASCII information separators.
    const name = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[iİı]/giu, "[iİı]");
    // TDLib measures entity positions in UTF-16 units, as do JS match indexes.
    // Matching the whole targeted command keeps its mention out of the entity list.
    const pattern = new RegExp(
      "(?:(?<![^\\p{White_Space}\\u001c-\\u001f])/[A-Za-z0-9_İı]+)?@" +
        name +
        "(?![\\p{L}\\p{N}_])",
      "giu",
    );
    for (const match of text.matchAll(pattern)) {
      entities.push({
        _: "textEntity",
        offset: match.index,
        length: match[0].length,
        type: {
          _: match[0].startsWith("/") ? "textEntityTypeBotCommand" : "textEntityTypeMention",
        },
      });
    }
  }
  return { _: "formattedText", text, entities };
}

export function inputQuote(target, { quote, quoteBold = [] }) {
  if (!quote) {
    return null;
  }
  const position = target.text.indexOf(quote);
  if (position < 0) {
    throw new Error("replyToSut.quote is not in the target message");
  }
  const entities = quoteBold
    .map((span) => {
      const offset = quote.indexOf(span);
      if (offset < 0) {
        throw new Error("replyToSut.quoteBold is not in the quote");
      }
      return { _: "textEntity", offset, length: span.length, type: { _: "textEntityTypeBold" } };
    })
    .toSorted((a, b) => a.offset - b.offset);
  if (target.contentType !== "messageRichMessage") {
    return { _: "inputTextQuote", position, text: { _: "formattedText", text: quote, entities } };
  }
  // A rich message needs rich_texts and an empty formatted text, even for a plain selection.
  const plain = (text) => ({ _: "richTextPlain", text });
  const texts = [];
  let cursor = 0;
  for (const { offset, length } of entities) {
    if (offset < cursor) {
      throw new Error("replyToSut.quoteBold contains overlapping spans");
    }
    if (offset > cursor) {
      texts.push(plain(quote.slice(cursor, offset)));
    }
    cursor = offset + length;
    texts.push({ _: "richTextBold", text: plain(quote.slice(offset, cursor)) });
  }
  if (cursor < quote.length) {
    texts.push(plain(quote.slice(cursor)));
  }
  return {
    _: "inputTextQuote",
    position,
    text: formattedText(""),
    rich_texts: [{ _: "richTexts", texts }],
  };
}

function photoContent(path, caption) {
  return {
    _: "inputMessagePhoto",
    photo: {
      _: "inputPhoto",
      photo: { _: "inputFileLocal", path },
      thumbnail: null,
      video: null,
      added_sticker_file_ids: [],
      width: 0,
      height: 0,
    },
    caption,
    show_caption_above_media: false,
    self_destruct_type: null,
    has_spoiler: false,
  };
}

const options = {
  _: "messageSendOptions",
  disable_notification: true,
  from_background: false,
  scheduling_state: null,
};

export function messageRequest({ chatId, username, action, replyTo, quote = null, files = [] }) {
  const { text, forumTopicId } = action;
  const target = {
    chat_id: chatId,
    topic_id:
      forumTopicId == null ? null : { _: "messageTopicForum", forum_topic_id: forumTopicId },
    reply_to: replyTo
      ? {
          _: "inputMessageReplyToMessage",
          message_id: replyTo,
          quote,
          checklist_task_id: 0,
          poll_option_id: "",
        }
      : null,
    options,
  };
  const formatted = formattedText(text, username);
  if (files.length > 1) {
    return {
      _: "sendMessageAlbum",
      ...target,
      input_message_contents: files.map((file, i) =>
        photoContent(file, i === 0 ? formatted : formattedText("")),
      ),
    };
  }
  return {
    _: "sendMessage",
    ...target,
    reply_markup: null,
    input_message_content: files.length
      ? photoContent(files[0], formatted)
      : {
          _: "inputMessageText",
          text: formatted,
          disable_web_page_preview: false,
          clear_draft: true,
        },
  };
}

export function forwardRequest(chatId, ids) {
  return {
    _: "forwardMessages",
    chat_id: chatId,
    topic_id: null,
    from_chat_id: chatId,
    message_ids: ids,
    options,
    send_copy: false,
    remove_caption: false,
  };
}
