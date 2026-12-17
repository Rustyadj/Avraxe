import { h } from "../core/dom.js";
import { check, field, form, input } from "./components.js";

/** The sign-in screen. The token is held in memory only, unless the user opts in for this tab. */
export function signInScreen({ onSubmit, message }) {
  const token = input({ name: "token", type: "password", autocomplete: "off", required: true, placeholder: "Paste an access token", spellcheck: "false" });
  const el = h("main", { class: "signin" },
    h("div", { class: "signin-card" },
      h("div", { class: "brand" }, h("span", { class: "brand-mark", "aria-hidden": "true" }, "A"), h("span", { class: "brand-name" }, "Avraxe", h("small", null, "OS"))),
      h("h1", { text: "Sign in" }),
      h("p", { text: "Use an access token issued by this Avraxe server." }),
      message && h("div", { class: "alert warn", role: "status", text: message }),
      h("section", { class: "card" }, h("div", { class: "card-body" },
        form({
          submitLabel: "Continue",
          children: [
            field("Access token", token, "Owners mint one with the bootstrap command; others receive one from an owner."),
            check("Keep me signed in on this tab", { name: "remember", value: "1" }),
          ],
          onSubmit: (values) => onSubmit(values.token.trim(), values.remember === "1"),
        }))),
      h("p", { class: "signin-foot", text: "Without “keep me signed in”, the token lives only in this page’s memory." })));
  queueMicrotask(() => token.focus());
  return el;
}
