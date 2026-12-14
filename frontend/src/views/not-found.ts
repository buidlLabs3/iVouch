import { emptyState } from "../dom.js";
import { navigate } from "../router.js";

export const renderNotFound = (host: HTMLElement): void => {
  host.replaceChildren(
    emptyState(
      "Screen not found",
      "That link does not point at a Vouch screen.",
      undefined
    )
  );
  const action = document.createElement("button");
  action.className = "btn btn-primary";
  action.textContent = "Back to Shop";
  action.addEventListener("click", () => navigate("/"));
  host.querySelector(".empty")?.append(action);
};
