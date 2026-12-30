import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { t } from "../../lib/reactive/i18n.ts";
import { DetailHeader, MemberKitActions } from "./access-details.tsx";
import { DeviceRows } from "./access-list.tsx";
import type { AccessModel } from "./access-model.ts";
import { AccessRow, CheckRunningLink, ChoiceText, Glyph, PageLink } from "./access-parts.tsx";
import { roleText } from "./access-text.ts";

function Step(props: { title: string; body?: string; children?: JSX.Element }) {
  return (
    <li class="access-step">
      <div class="access-step__content">
        <h3>{props.title}</h3>
        <Show when={props.body}>
          <p class="access-note">{props.body}</p>
        </Show>
        {props.children}
      </div>
    </li>
  );
}

function StopItsWork() {
  return (
    <Step title={roleText("stepCheckRunning")} body={roleText("stepCheckRunningBody")}>
      <CheckRunningLink />
    </Step>
  );
}

function KitLink(props: { page: AccessModel }) {
  return (
    <PageLink page={props.page} params={{ view: "kit-used" }}>
      {roleText("stepLostKitAction")}
    </PageLink>
  );
}

export function HelpMenu(props: { page: AccessModel }) {
  const hasKit = () => props.page.owner() || props.page.self()?.recoveryKit === true;
  return (
    <>
      <DetailHeader title={roleText("help")} detail={roleText("helpAsk")} />
      <ul class="settings-group access-list">
        <AccessRow
          page={props.page}
          params={{ view: "lost" }}
          icon={<Glyph name="smartphone" />}
          title={roleText("helpLost")}
        />
        <Show when={hasKit()}>
          <AccessRow
            page={props.page}
            params={{ view: "kit-used" }}
            icon={<Glyph name="key" />}
            title={roleText("helpKit")}
          />
        </Show>
        <AccessRow
          page={props.page}
          params={{ view: "unknown" }}
          icon={<Glyph name="circleQuestionMark" />}
          title={roleText("helpUnknown")}
        />
      </ul>
    </>
  );
}

export function LostDevice(props: { page: AccessModel }) {
  const remove = () => (
    <Step title={roleText("stepRemoveLost")} body={roleText("stepRemoveLostBody")}>
      <DeviceRows page={props.page} exceptCurrent />
      <p class="access-note">{roleText(props.page.owner() ? "otherPerson" : "askOwner")}</p>
    </Step>
  );
  return (
    <>
      <DetailHeader title={roleText("helpLost")} />
      <ol class="access-steps-list">
        <Show
          when={props.page.owner()}
          fallback={
            <>
              <Show when={props.page.self()?.recoveryKit}>
                <Step title={roleText("stepLostKit")} body={roleText("stepLostKitMember")}>
                  <KitLink page={props.page} />
                </Step>
              </Show>
              {remove()}
            </>
          }
        >
          {remove()}
          <Step title={roleText("stepLostKit")} body={roleText("stepLostKitOwner")}>
            <KitLink page={props.page} />
          </Step>
        </Show>
        <StopItsWork />
      </ol>
    </>
  );
}

export function StolenKit(props: { page: AccessModel }) {
  return (
    <>
      <DetailHeader title={roleText("helpKit")} />
      <Show
        when={props.page.owner()}
        fallback={
          <>
            <Show when={!props.page.self()?.recoveryKit}>
              <p class="access-note">{roleText("stepNoKit")}</p>
            </Show>
            <ol class="access-steps-list">
              <Show when={props.page.self()?.recoveryKit}>
                <Step title={roleText("stepNewKit")} body={roleText("stepNewKitBody")}>
                  <MemberKitActions page={props.page} />
                </Step>
              </Show>
              <Step title={roleText("stepRemoveUnknown")}>
                <DeviceRows page={props.page} exceptCurrent />
                <p class="access-note">{roleText("askOwner")}</p>
              </Step>
              <StopItsWork />
            </ol>
          </>
        }
      >
        <ol class="access-steps-list">
          <Step title={roleText("stepReset")} body={roleText("stepResetBody")}>
            <Show
              when={props.page.local()}
              fallback={
                <p class="access-note">
                  <ChoiceText
                    text="stepResetElsewhere"
                    choices={{ reset: t("openclawId.resetRemoteAccess") }}
                  />
                </p>
              }
            >
              <button
                type="button"
                class="btn danger access-action__button"
                disabled={props.page.disabled()}
                onClick={() => props.page.host.resetAccess()}
              >
                {t("openclawId.resetRemoteAccess")}
              </button>
            </Show>
          </Step>
          <Step title={roleText("stepResetNew")} body={roleText("stepResetNewBody")} />
          <Step title={roleText("stepResetPeople")} body={roleText("stepResetPeopleBody")} />
        </ol>
      </Show>
    </>
  );
}

export function UnknownDevice(props: { page: AccessModel }) {
  const memberKit = () => !props.page.owner() && props.page.self()?.recoveryKit === true;
  return (
    <>
      <DetailHeader title={roleText("helpUnknown")} />
      <ol class="access-steps-list">
        <Step title={roleText("stepCheck")} body={roleText("stepCheckBody")}>
          <DeviceRows page={props.page} exceptCurrent />
          <Show when={props.page.owner()}>
            <p class="access-note">{roleText("otherPerson")}</p>
          </Show>
        </Step>
        <Show when={props.page.owner() || memberKit()}>
          <Step title={roleText("stepFromKit")} body={roleText("stepFromKitBody")}>
            <KitLink page={props.page} />
          </Step>
        </Show>
        <Step title={roleText("stepRemoveIt")} body={roleText("stepRemoveItBody")}>
          <Show when={!props.page.owner()}>
            <p class="access-note">{roleText("askOwner")}</p>
          </Show>
        </Step>
        <StopItsWork />
      </ol>
    </>
  );
}
