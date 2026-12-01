import type { JSX } from "@solidjs/web";
import { type ConfigValueUnit, formatConfigUnitPreview } from "./config-form.units.ts";

/** Number input between -/+ buttons, followed by the unit and a readable conversion. */
export function ConfigStepperField(props: {
  control: JSX.Element;
  label: string;
  step: number;
  compact?: boolean;
  disabled?: boolean;
  canStep: (direction: -1 | 1) => boolean;
  onStep: (direction: -1 | 1) => void;
  unit?: ConfigValueUnit;
  value: number | undefined;
}) {
  const button = (direction: -1 | 1) => (
    <>
      {!props.compact && (
        <button
          type="button"
          class="cfg-stepper__button"
          aria-label={`${props.label}: ${direction < 0 ? "-" : "+"}${props.step}`}
          disabled={props.disabled || !props.canStep(direction)}
          onClick={() => props.onStep(direction)}
        >
          {direction < 0 ? "−" : "+"}
        </button>
      )}
    </>
  );
  return (
    <span class="cfg-stepper-field">
      <span class="cfg-stepper">
        {button(-1)}
        {props.control}
        {button(1)}
      </span>
      {props.unit && (
        <span class="cfg-unit">{formatConfigUnitPreview(props.value, props.unit)}</span>
      )}
    </span>
  );
}
