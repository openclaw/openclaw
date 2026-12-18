import { EventEmitter } from "node:events";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import type { Argument, Command, Option } from "commander";
import { pluginInstanceInvocation } from "./plugin-instance-invocation.js";
import {
  getPluginServiceSchedulerBinding,
  withPluginServiceSchedulerBinding,
} from "./service-scheduler-binding.js";

const commands = new WeakSet<Command>();
const parsers = new WeakSet<Option | Argument>();

function bindCallback<T>(value: T): T {
  const instance = pluginInstanceInvocation.getStore()?.instance;
  if (typeof value !== "function" || !instance) {
    return value;
  }
  const scheduler = getPluginServiceSchedulerBinding();
  const bound = function (this: unknown, ...args: unknown[]) {
    return withPluginServiceSchedulerBinding(scheduler, () =>
      instance.run(() => Reflect.apply(value, this, args)),
    );
  };
  // SAFETY: The wrapper forwards the same receiver, arguments, and return value.
  return bound as T;
}

function bindCommandCallback<T>(value: T, toCommandFailure: (error: unknown) => unknown): T {
  const callback = bindCallback(value);
  if (callback === value || typeof callback !== "function") {
    return value;
  }
  const bound = function (this: unknown, ...args: unknown[]) {
    try {
      const result: unknown = Reflect.apply(callback, this, args);
      return isPromiseLike(result)
        ? Promise.resolve(result).catch((error: unknown) => {
            throw toCommandFailure(error);
          })
        : result;
    } catch (error) {
      throw toCommandFailure(error);
    }
  };
  // SAFETY: Like bindCallback, this forwards the native callback's receiver, arguments and result.
  return bound as T;
}

function bindConfiguration<T>(value: T): T {
  if (!value || typeof value !== "object") {
    return value;
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const descriptor of Object.values(descriptors)) {
    if ("value" in descriptor) {
      descriptor.value = bindCallback(descriptor.value);
    }
  }
  return Object.create(Object.getPrototypeOf(value), descriptors);
}

function bindParser(parser: Option | Argument): void {
  if (parsers.has(parser)) {
    return;
  }
  parsers.add(parser);
  const argParser = parser.argParser;
  Object.defineProperty(parser, "argParser", {
    configurable: true,
    writable: true,
    value(this: Option | Argument, callback: Parameters<Option["argParser"]>[0]) {
      return Reflect.apply(argParser, this, [bindCallback(callback)]);
    },
  });
  if (parser.parseArg) {
    parser.parseArg = bindCallback(parser.parseArg);
  }
}

function bindStoredCallbackCollection(
  target: object,
  key: string,
  bind: (value: unknown) => unknown = bindCallback,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  const stored: unknown = descriptor?.value;
  if (!descriptor || !stored || typeof stored !== "object" || Array.isArray(stored)) {
    throw new Error(`Unsupported native CLI callback collection: ${key}`);
  }
  const callbacks = Object.create(Object.getPrototypeOf(stored));
  for (const name of Reflect.ownKeys(stored)) {
    const entry = Object.getOwnPropertyDescriptor(stored, name)!;
    if ("value" in entry) {
      if (Array.isArray(entry.value)) {
        const values: unknown[] = entry.value;
        const descriptors = Object.fromEntries(
          Reflect.ownKeys(values).flatMap((arrayKey) => {
            const arrayDescriptor = Object.getOwnPropertyDescriptor(values, arrayKey);
            return arrayDescriptor ? [[arrayKey, arrayDescriptor] as const] : [];
          }),
        );
        for (let index = 0; index < values.length; index++) {
          const value = descriptors[index];
          if (value && "value" in value) {
            value.value = bind(value.value);
          }
        }
        const rebound: unknown[] = [];
        Object.setPrototypeOf(rebound, Object.getPrototypeOf(values));
        entry.value = Object.defineProperties(rebound, descriptors);
      } else {
        entry.value = bind(entry.value);
      }
    }
    Object.defineProperty(callbacks, name, entry);
  }
  Object.defineProperty(target, key, { ...descriptor, value: callbacks });
}

function bindPreparedCommandCallbacks(
  program: Command,
  toCommandFailure: (error: unknown) => unknown,
): void {
  const bindSlot = (key: string, bind: (value: unknown) => unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(program, key);
    if (!descriptor || !("value" in descriptor)) {
      throw new Error(`Unsupported native Commander callback slot: ${key}`);
    }
    Object.defineProperty(program, key, {
      ...descriptor,
      value: bind(descriptor.value),
    });
  };
  bindSlot("_actionHandler", (value) => bindCommandCallback(value, toCommandFailure));
  bindSlot("_exitCallback", bindCallback);
  bindStoredCallbackCollection(program, "_lifeCycleHooks", (value) =>
    bindCommandCallback(value, toCommandFailure),
  );
  program.configureHelp(bindConfiguration(program.configureHelp()));
  program.configureOutput(bindConfiguration(program.configureOutput()));
  for (const parser of [...program.options, ...program.registeredArguments]) {
    bindParser(parser);
  }
}

function bindPluginCliEvents(program: EventEmitter, adoptPrepared: boolean): void {
  const listenerOrigins = new WeakMap<Function, Function>();
  const wrapListener = <T extends Function>(listener: T) => {
    const managed = bindCallback(listener);
    if (managed === listener) {
      return listener;
    }
    const bound = function (this: EventEmitter, ...args: unknown[]) {
      return Reflect.apply(managed, this, args);
    };
    Object.defineProperty(bound, "listener", {
      value: Reflect.get(listener, "listener") ?? listener,
    });
    listenerOrigins.set(bound, listener);
    return bound;
  };
  if (adoptPrepared) {
    bindStoredCallbackCollection(program, "_events", (listener) =>
      typeof listener === "function" ? wrapListener(listener) : listener,
    );
  }
  for (const name of ["on", "addListener", "prependListener"] as const) {
    const method = program[name];
    program[name] = function (event, listener) {
      return method.call(this, event, wrapListener(listener));
    };
  }
  for (const name of ["removeListener", "off"] as const) {
    const method = program[name];
    program[name] = function (event, listener) {
      const registered = this.rawListeners(event).findLast(
        (candidate) =>
          candidate === listener ||
          Reflect.get(candidate, "listener") === listener ||
          listenerOrigins.get(candidate) === listener,
      );
      const needsOrigin =
        registered && registered !== listener && Reflect.get(registered, "listener") !== listener;
      return method.call(this, event, needsOrigin ? registered : listener);
    };
  }
}

export function bindPluginCliProgram(
  program: Command,
  toCommandFailure: (error: unknown) => unknown,
  adoptPrepared = false,
): void {
  if (commands.has(program)) {
    return;
  }
  commands.add(program);
  const adopt = adoptPrepared && pluginInstanceInvocation.getStore()?.instance !== undefined;
  if (adopt) {
    bindPreparedCommandCallbacks(program, toCommandFailure);
  }

  for (const [name, callbackIndex] of [
    ["action", 0],
    ["hook", 1],
    ["exitOverride", 0],
    ["addHelpText", 1],
    ["configureHelp", undefined],
    ["configureOutput", undefined],
  ] as const) {
    const method = program[name];
    Object.defineProperty(program, name, {
      configurable: true,
      writable: true,
      value(this: Command, ...args: unknown[]) {
        return Reflect.apply(
          method,
          this,
          args.map((arg, index) =>
            callbackIndex === undefined
              ? bindConfiguration(arg)
              : index === callbackIndex
                ? name === "action" || name === "hook"
                  ? bindCommandCallback(arg, toCommandFailure)
                  : bindCallback(arg)
                : arg,
          ),
        );
      },
    });
  }

  if (program instanceof EventEmitter) {
    bindPluginCliEvents(program, adopt);
  }

  const createCommand = program.createCommand.bind(program);
  program.createCommand = function (name) {
    const command = createCommand.call(this, name);
    bindPluginCliProgram(command, toCommandFailure, true);
    return command;
  };
  const addCommand = program.addCommand.bind(program);
  program.addCommand = function (command, options) {
    bindPluginCliProgram(command, toCommandFailure, true);
    return addCommand.call(this, command, options);
  };
  const createOption = program.createOption.bind(program);
  program.createOption = function (flags, description) {
    const option = createOption.call(this, flags, description);
    bindParser(option);
    return option;
  };
  for (const name of ["addOption", "addHelpOption"] as const) {
    const method = program[name];
    program[name] = function (option) {
      bindParser(option);
      return method.call(this, option);
    };
  }
  const createArgument = program.createArgument.bind(program);
  program.createArgument = function (name, description) {
    const argument = createArgument.call(this, name, description);
    bindParser(argument);
    return argument;
  };
  const addArgument = program.addArgument.bind(program);
  program.addArgument = function (argument) {
    bindParser(argument);
    return addArgument.call(this, argument);
  };
  for (const command of program.commands) {
    bindPluginCliProgram(command, toCommandFailure, adopt);
  }
}
