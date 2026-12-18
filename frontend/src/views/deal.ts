import { newIdempotencyKey, type DealDetail, type DealState, type Message } from "../api.js";
import {
  banner, button, copy, countdown, el, field, hashRow, money,
  openSheet, setBusy, setHeaderTitle, setHeaderSubtitle, stateChip, toast, toBaseUnits
} from "../dom.js";
import { icons } from "../icons.js";
import { registerCleanup } from "../lifecycle.js";
import { qrSvg } from "../qr.js";
import { navigate } from "../router.js";
import { session } from "../state.js";
import { clearWalletKey, loadWalletKey, saveWalletKey } from "../wallet-key.js";
import { haptic } from "../telegram.js";

const CURRENT_STEP: Record<DealState, number> = {
  DRAFT: 0,
  AWAITING_FUND: 1,
  FUNDED: 1,
  RELEASED: 3,
  REFUNDED: 1,
  DISPUTED: 1
};

const STEPS = ["Created", "Funded", "Released", "Paid out"];

const explorer = (hash: string): string => "https://testnet.explorer.nervos.org/transaction/" + hash;

const messageOf = (error: unknown): string => error instanceof Error ? error.message : "Something went wrong.";

const webAuthnSupported = (): boolean => {
  try {
    const n = navigator as any;
    return Boolean(window.PublicKeyCredential && n.credentials?.get && window.isSecureContext);
  } catch {
    return false;
  }
};

const shortDealId = (id: string): string => id.slice(0, 4) + "…" + id.slice(-4);

const stateLine = (deal: DealDetail, isBuyer: boolean): string => {
  switch (deal.state) {
    case "DRAFT":
      return "Draft · You (" + (isBuyer ? "Buyer" : "Seller") + ")";
    case "AWAITING_FUND":
      return isBuyer ? "Awaiting deposit · You (Buyer)" : "Awaiting buyer deposit · You (Seller)";
    case "FUNDED":
      return isBuyer ? "Funds locked · You (Buyer)" : "Funds locked · You (Seller)";
    case "RELEASED":
      if (deal.payoutConfirmedAt) {
        return "Paid out · Seller settled over Fiber";
      }
      return "Released · payout pending";
    case "REFUNDED":
      return "Refunded · CKB returned to buyer";
    case "DISPUTED":
      return "In dispute · arbiter review";
  }
};

const signatureField = (label: string, hint: string): { input: HTMLInputElement; node: HTMLElement } => {
  const input = el("input", { attrs: { placeholder: "0x…", autocomplete: "off", autocapitalize: "none", spellcheck: "false" } });
  return { input, node: field(input, label, hint) };
};

const isSignature = (value: string): boolean => /^0x[0-9a-fA-F]{130}$/.test(value.trim());

const deriveLockArgsFromPk = async (pk: string): Promise<string | null> => {
  try {
    // @ts-ignore - loaded from CDN at runtime
    const mod: any = await import("https://esm.sh/@ckb-ccc/core@1.24.0");
    const ccc = mod.ccc ?? mod.default?.ccc ?? mod.default;
    const client = new ccc.ClientPublicTestnet({ url: "https://testnet.ckb.dev" });
    const signer = new ccc.SignerCkbPrivateKey(client, pk);
    const addr = await signer.getInternalAddress();
    const parsed = await ccc.Address.fromString(addr, client);
    return String(parsed.script.args).toLowerCase();
  } catch {
    return null;
  }
};

export const renderDeal = async (host: HTMLElement, id: string): Promise<void> => {
  if (!/^[0-9a-f]{24}$/.test(id)) {
    host.replaceChildren(banner("error", "Deal unavailable", "The deal link is malformed."));
    return;
  }
  const { api, user } = session();
  let deal: DealDetail;
  let fiberPayments: any[] = [];
  try {
    deal = await api.deal(id);
  } catch (error) {
    host.replaceChildren(banner("error", "Deal unavailable", messageOf(error)));
    host.append(button("Back to Deals", () => navigate("/deals"), "secondary"));
    return;
  }
  setHeaderTitle(deal.listing.title);
  let messages: Message[] = [];
  try {
    messages = (await api.messages(id)).items;
  } catch {
    messages = [];
  }
  try { fiberPayments = await api.fiberPayments(); } catch { fiberPayments = []; }

  const isBuyer = deal.buyerId === user.id;
  const isSeller = deal.sellerId === user.id;
  let tab: "order" | "chat" = "order";
  let draft = "";
  const paymentStorageKey = "vouch:pay-state:" + id;
  const readPaymentState = (): { sent: boolean; hash: string | null } => {
    try {
      const raw = sessionStorage.getItem(paymentStorageKey);
      if (!raw) return { sent: false, hash: null };
      const parsed = JSON.parse(raw) as { sent?: boolean; hash?: string | null };
      return { sent: Boolean(parsed.sent), hash: parsed.hash ?? null };
    } catch {
      return { sent: false, hash: null };
    }
  };
  const writePaymentState = (sent: boolean, hash: string | null): void => {
    try { sessionStorage.setItem(paymentStorageKey, JSON.stringify({ sent, hash })); } catch { /* ignore */ }
  };
  const initialPayment = readPaymentState();
  let acknowledgedFunding = initialPayment.sent;
  let paymentSent = initialPayment.sent;
  let paymentTxHash: string | null = initialPayment.hash;
  let fundingConfirmations: number | null = null;
  let fundingTxHash: string | null = null;
  let closed = false;
  let sellerInvoiceInput: HTMLInputElement | null = null;

  const paymentKey = (): string => {
    const key = "vouch:pay:" + deal.id;
    const stored = sessionStorage.getItem(key);
    if (stored) return stored;
    const created = newIdempotencyKey("pay");
    sessionStorage.setItem(key, created);
    return created;
  };

  const hoursLeft = (): string => {
    const delta = new Date(deal.timeoutAt).getTime() - Date.now();
    const h = Math.max(0, Math.floor(delta / 3_600_000));
    return h + "h";
  };

  const syncHeader = (): void => {
    setHeaderTitle(deal.listing.title);
    setHeaderSubtitle(isBuyer
      ? "You (Buyer) · @" + (user.vouchName ?? user.firstName ?? "")
      : "You (Seller) · " + hoursLeft() + " left");
  };

  const refresh = async (): Promise<void> => {
    deal = await api.deal(id);
    try { fiberPayments = await api.fiberPayments(); } catch { fiberPayments = []; }
    if (deal.state === "FUNDED" || deal.state === "RELEASED" || deal.state === "REFUNDED") {
      paymentSent = false;
      paymentTxHash = null;
      fundingConfirmations = null;
      fundingTxHash = null;
      writePaymentState(false, null);
    }
    syncHeader();
    paint();
  };

  const setStoredPk = (pk: string): void => { void saveWalletKey(user.id, pk); };
  const setStoredPkAsync = async (pk: string): Promise<void> => { await saveWalletKey(user.id, pk); };
  const getStoredPkAsync = (): Promise<string | null> => loadWalletKey(user.id);

  const autoFund = async (): Promise<void> => {
    let pk = await loadWalletKey(user.id);
    if (paymentSent) {
      toast("Payment already sent. Waiting for CKB confirmation.", "info");
      return;
    }
    if (pk) {
      const derived = await deriveLockArgsFromPk(pk);
      const expectedBuyer = (deal.buyerLockHash ?? "").toLowerCase();
      if (!derived || (expectedBuyer && derived !== expectedBuyer)) {
        await clearWalletKey(user.id);
        pk = null;
      }
    }
    if (!pk) {
      pk = await loadWalletKey(user.id);
    }
    if (!pk) {
      const entered = window.prompt("Paste your Vouch wallet private key (0x…) once. It stays on this device and auto-pays next time.");
      if (!entered) return;
      pk = entered.trim();
      if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) {
        toast("Invalid private key", "error");
        return;
      }
      await setStoredPkAsync(pk);
    }
    if (webAuthnSupported()) {
      try { await api.verifyPasskey(); }
      catch (error) { toast(messageOf(error), "error"); return; }
    }
    let ccc: any;
    try {
      // @ts-ignore - loaded from CDN at runtime
      const mod: any = await import("https://esm.sh/@ckb-ccc/core@1.24.0");
      ccc = mod.ccc ?? mod.default?.ccc ?? mod.default;
    } catch {
      toast("Could not load the CKB library", "error");
      return;
    }
    const client = new ccc.ClientPublicTestnet({ url: "https://testnet.ckb.dev" });
    let signer: any;
    try {
      signer = new ccc.SignerCkbPrivateKey(client, pk);
    } catch {
      toast("Invalid private key", "error");
      return;
    }
    let fromAddr: string;
    try {
      fromAddr = await signer.getInternalAddress();
    } catch {
      toast("Invalid private key", "error");
      return;
    }
    const priceShannons = BigInt(toBaseUnits(deal.amountUsd) ?? "0");
    const baseRequired = priceShannons + BigInt(deal.escrowMinimumCapacityShannons);
    const required = baseRequired + 100000n;
    let balance: bigint;
    try {
      const lock = (await ccc.Address.fromString(fromAddr, client)).script;
      balance = await client.getBalanceSingle(lock);
    } catch {
      toast("Could not read wallet balance", "error");
      return;
    }
    if (balance < required) {
      toast("Insufficient balance in your Vouch wallet. Send manually from an external wallet.", "error");
      return;
    }
    try {
      const funding = await api.requestPayment(deal.id, paymentKey());
      const escrowScript = (await ccc.Address.fromString(funding.fundingAddress, client)).script;
      const tx = ccc.Transaction.from({
        outputs: [{ lock: escrowScript, capacity: BigInt(funding.minimumCkbCapacityShannons) }],
        outputsData: ["0x"]
      });
      await tx.completeInputsByCapacity(signer);
      await tx.completeFeeBy(signer, 1000);
      const signed = await signer.signTransaction(tx);
      const txHash = await client.sendTransaction(signed, "passthrough");
      haptic.success();
      paymentSent = true;
      paymentTxHash = txHash;
      fundingTxHash = txHash;
      acknowledgedFunding = true;
      writePaymentState(true, txHash);
      toast("Payment sent. Waiting for CKB confirmation.", "success");
      await refresh();
    } catch (error) {
      const msg = messageOf(error);
      if (/duplicate|PoolReject/i.test(msg)) {
        paymentSent = true;
        acknowledgedFunding = true;
        writePaymentState(true, paymentTxHash);
        toast("Payment already submitted. Waiting for CKB confirmation.", "info");
        await refresh();
      } else {
        toast(msg, "error");
      }
    }
  };

  const progressBar = (): HTMLElement => {
    const current = deal.state === "RELEASED" && deal.payoutConfirmedAt
      ? 4
      : CURRENT_STEP[deal.state];
    return el("div", { class: "progress" }, [
      el("div", { class: "progress-track" }, STEPS.map((_, index) =>
        el("span", {
          class: "progress-seg " + (index < current ? "done" : index === current ? "current" : "")
        })
      )),
      el("div", { class: "progress-labels" }, STEPS.map((label, index) =>
        el("span", {
          class: "progress-label " + (index < current ? "done" : index === current ? "current" : ""),
          text: label
        })
      ))
    ]);
  };

  const stateRow = (): HTMLElement => {
    const timed: DealState[] = ["DRAFT", "AWAITING_FUND", "FUNDED", "DISPUTED"];
    return el("div", { class: "state-row" }, [
      el("span", { class: "state-label", text: stateLine(deal, isBuyer) }),
      timed.includes(deal.state)
        ? el("span", { class: "state-timer", text: countdown(deal.timeoutAt) + " left" })
        : null
    ]);
  };

  const fundingCard = (): HTMLElement => {
    const priceShannons = BigInt(toBaseUnits(deal.amountUsd) ?? "0");
    const totalShannons = priceShannons + BigInt(deal.escrowMinimumCapacityShannons);
    const totalCkb = (Number(totalShannons) / 100_000_000).toFixed(8).replace(/\.?0+$/, "");
    const qr = qrSvg(deal.escrowAddress);
    return el("section", { class: "card funding-card" }, [
      el("div", { class: "funding-head" }, [
        el("div", { class: "funding-main" }, [
          el("span", { class: "funding-label", text: "Send total CKB" }),
          el("div", { class: "funding-amount" }, [
            document.createTextNode(totalCkb),
            el("span", { class: "funding-unit", text: "CKB" })
          ]),
          el("p", {
            class: "funding-meta mono",
            text: "@" + (deal.seller.vouchName ?? deal.seller.firstName) + " · Deal " + shortDealId(deal.id)
          })
        ]),
        qr ? el("div", { class: "qr", html: qr }) : null
      ]),
      el("div", { class: "address-box mono", text: deal.escrowAddress }),
      el("div", { class: "copy-row" }, [
        el("button", {
          class: "btn btn-soft btn-block",
          html: icons.copy + "<span>Copy address</span>",
          attrs: { type: "button" },
          on: { click: () => void copy(deal.escrowAddress, "Address copied") }
        })
      ]),
      el("div", { class: "warn-bar" }, [
        el("span", { class: "warn-icon", html: icons.warning }),
        el("span", { text: "Send at least " + totalCkb + " CKB (price + cell capacity)." })
      ])
    ]);
  };

  const networkCard = (): HTMLElement => {
    const conf = Math.max(0, Math.min(6, fundingConfirmations ?? 0));
    const tx = paymentTxHash ?? fundingTxHash;
    const nodes: (HTMLElement | null)[] = [
      el("div", { class: "network-head" }, [
        el("strong", { text: "Waiting for CKB network" }),
        el("span", { class: "network-count", text: conf + "/6 blocks" })
      ]),
      el("div", { class: "network-bars" }, Array.from({ length: 6 }, (_, i) =>
        el("span", { class: "network-bar" + (i < conf ? " done" : "") })
      )),
      el("p", { class: "network-note", text: "~1–3 min after send · Credited after 6 CKB confirmations" })
    ];
    if (tx) {
      nodes.push(el("a", { class: "btn btn-quiet btn-block", text: "View transaction", attrs: { href: explorer(tx), target: "_blank", rel: "noopener" } }));
    }
    return el("section", { class: "card network-card" }, nodes.filter(Boolean) as HTMLElement[]);
  };

  const amountRusd = (): string => Number(deal.amountUsd).toFixed(2);

  const proofRows = (): HTMLElement[] => {
    const rows: HTMLElement[] = [];
    if (deal.fundingTxHash) rows.push(hashRow("CKB funding", deal.fundingTxHash, explorer(deal.fundingTxHash)));
    if (deal.releaseTxHash) rows.push(hashRow("CKB release", deal.releaseTxHash, explorer(deal.releaseTxHash)));
    if (deal.payoutPaymentHash && deal.state !== "RELEASED") rows.push(hashRow("Fiber payment", deal.payoutPaymentHash));
    return rows;
  };

  const fundedBuyerCard = (): HTMLElement => {
    return el("section", { class: "card deal-card" }, [
      el("div", { class: "deal-card-head" }, [
        el("div", { class: "deal-status-green" }, [
          el("span", { class: "deal-icon-green", html: icons.lock }),
          el("span", { text: "Funds locked in escrow" })
        ]),
        el("span", { class: "deal-timer-badge" }, [
          el("span", { html: icons.clock }),
          el("span", { text: hoursLeft() + "h left" })
        ])
      ]),
      el("div", { class: "deal-amount" }, [
        document.createTextNode(amountRusd()),
        el("span", { class: "deal-amount-unit", text: "CKB" })
      ]),
      el("div", { class: "deal-status-box deal-status-box-green" }, [
        el("span", { class: "deal-status-icon green", html: icons.check }),
        el("div", {}, [
          el("strong", { text: "Escrow funded" }),
          el("p", { class: "muted small", text: "Locked on Fiber until you release" })
        ])
      ]),
      el("div", { class: "deal-status-box " + (deal.seller.fiberPubkey && deal.invoiceSubmitted ? "deal-status-box-green" : "deal-status-box-blue") }, [
        el("span", { class: "deal-status-icon " + (deal.seller.fiberPubkey && deal.invoiceSubmitted ? "green" : "blue"), html: deal.seller.fiberPubkey && deal.invoiceSubmitted ? icons.check : icons.clock }),
        el("div", {}, [
          el("strong", { text: deal.seller.fiberPubkey
            ? (deal.invoiceSubmitted ? "Seller invoice received" : "Waiting for seller")
            : "Seller Fiber identity required" }),
          el("p", { class: "muted small", text: deal.seller.fiberPubkey
            ? (deal.invoiceSubmitted ? "Buyer can release over Fiber." : "Seller must submit a Fiber invoice.")
            : "The seller must log in again to receive a Fiber identity." })
        ])
      ]),
      el("details", { class: "deal-disclosure" }, [
        el("summary", { class: "deal-disclosure-summary" }, [
          el("span", { text: "Proof & payout details" }),
          el("span", { class: "chevron", html: icons.chevron })
        ]),
        el("div", { class: "deal-disclosure-body" }, proofRows().length ? proofRows() : [el("p", { class: "muted small", text: "No proof yet." })])
      ])
    ]);
  };

  const openReleaseSheet = async (): Promise<void> => {
    try {
      const external = true;
      const mode = "platform";
      const challenge = await api.releaseChallenge(deal.id, mode);
      const sheet = openSheet({ title: "Release escrow", subtitle: money(deal.amountUsd) + " CKB to " + (deal.seller.vouchName ?? deal.seller.firstName) + (external ? " over Fiber" : " directly") });
      const submit = el("button", { class: "btn btn-primary btn-block", text: "Submit release" });
      submit.addEventListener("click", () => {
        void (async () => {
          if (webAuthnSupported()) { try { await api.verifyPasskey(); } catch (e) { toast(messageOf(e), "error"); return; } }
          setBusy(submit, true, "Signing…");
          try {
            let pk = await loadWalletKey(user.id);
            if (pk) {
              const derived = await deriveLockArgsFromPk(pk);
              const expectedBuyer = (deal.buyerLockHash ?? "").toLowerCase();
              if (!derived || (expectedBuyer && derived !== expectedBuyer)) {
                await clearWalletKey(user.id);
                pk = null;
              }
            }
            if (!pk) {
              const addrHint = session().user.ckbAddress ? " (for " + session().user.ckbAddress + ")" : "";
              const entered = window.prompt("Paste your Vouch wallet private key (0x…)" + addrHint + " once to sign the release. It stays on this device and in your Telegram cloud.");
              if (!entered) { setBusy(submit, false); return; }
              pk = entered.trim();
              if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) { toast("Invalid private key", "error"); setBusy(submit, false); return; }
              const derivedPasted = await deriveLockArgsFromPk(pk);
              const expectedBuyerNow = (deal.buyerLockHash ?? "").toLowerCase();
              if (derivedPasted && expectedBuyerNow && derivedPasted !== expectedBuyerNow) {
                toast("That private key does not match your CKB address on this deal. Use the key for " + expectedBuyerNow + ".", "error");
                setBusy(submit, false);
                return;
              }
              await setStoredPkAsync(pk);
            }
            let ccc: any;
            try {
              // @ts-ignore - loaded from CDN at runtime
              const mod: any = await import("https://esm.sh/@ckb-ccc/core@1.24.0");
              ccc = mod.ccc ?? mod.default?.ccc ?? mod.default;
            } catch { toast("Could not load the CKB library", "error"); setBusy(submit, false); return; }
            const client = new ccc.ClientPublicTestnet({ url: "https://testnet.ckb.dev" });
            const signer = new ccc.SignerCkbPrivateKey(client, pk);
            const signature = await signer.signMessageRaw(challenge.message);
            const sig = signature.startsWith("0x") ? signature : "0x" + signature;
            setBusy(submit, true, "Submitting…");
            await api.release(deal.id, newIdempotencyKey("release"), { buyerSignature: sig });
            haptic.success();
            sheet.close();
            toast("Release submitted — waiting for CKB confirmation", "success");
            await refresh();
          } catch (error) {
            setBusy(submit, false);
            const msg = messageOf(error);
            if (/does not match your CKB address/i.test(msg)) {
              await clearWalletKey(user.id);
            }
            toast(msg, "error");
          }
        })();
      });
      const hint = external
        ? "Vouch signs the platform co-signature automatically. The seller must have submitted a verified Fiber invoice first."
        : (deal.sellerSignatureOnFile
            ? "The seller has already approved this release. Vouch applies the seller's signature automatically."
            : "The seller has not approved yet. Ask the seller to open this deal and tap Approve release.");
      sheet.body.append(
        banner("warn", "Irreversible once confirmed", external
          ? "This releases the escrowed CKB to the platform, which then pays the seller over Fiber. You cannot undo a confirmed release."
          : "This releases the escrowed CKB directly to the seller's CKB address. You cannot undo a confirmed release."),
        el("p", { class: "muted small", text: "Vouch signs the release with your stored wallet key. Vouch never asks for a private key." }),
        el("div", { class: "address", text: challenge.message }),
        el("button", { class: "btn btn-secondary btn-block", text: "Copy challenge", on: { click: () => void copy(challenge.message, "Challenge copied") } }),
        el("p", { class: "muted small", text: hint }),
        submit
      );
    } catch (error) {
      toast(messageOf(error), "error");
    }
  };

  const openDisputeSheet = (): void => {
    const sheet = openSheet({ title: "Open a dispute", subtitle: "Pause the release for arbiter review" });
    const reason = el("textarea", { attrs: { placeholder: "What went wrong? Include dates and what the chat shows.", maxlength: 2000 } });
    const submit = el("button", { class: "btn btn-danger btn-block", text: "Open dispute" });
    submit.addEventListener("click", () => {
      void (async () => {
        if (reason.value.trim().length < 10) {
          toast("Describe the problem in at least 10 characters", "error");
          return;
        }
        setBusy(submit, true, "Opening…");
        try {
          await api.openDispute(deal.id, newIdempotencyKey("dispute"), reason.value.trim());
          haptic.warning();
          sheet.close();
          toast("Dispute opened. The arbiter can now review.", "success");
          await refresh();
        } catch (error) {
          setBusy(submit, false);
          toast(messageOf(error), "error");
        }
      })();
    });
    sheet.body.append(
      banner("info", "Chat is the evidence", "The arbiter reviews this deal's chat and on-chain state. There is no file upload."),
      field(reason, "Reason", "10–2000 characters"),
      submit
    );
  };

  const invoiceCardSeller = (): HTMLElement => {
    if (!deal.seller.fiberPubkey) {
      const approved = Boolean(deal.sellerSignatureOnFile);
      const approve = el("button", { class: "btn btn-primary btn-block", text: approved ? "Release approved ✓" : "Approve release", attrs: { type: "button", ...(approved ? { disabled: true } : {}) } });
      if (!approved) {
        approve.addEventListener("click", () => {
          void (async () => {
            setBusy(approve, true, "Signing…");
            try {
              const challenge = await api.releaseChallenge(deal.id, "seller");
              let pk = await loadWalletKey(user.id);
              if (pk) {
                const derived = await deriveLockArgsFromPk(pk);
                const expectedSeller = (deal.sellerLockHash ?? "").toLowerCase();
                if (!derived || (expectedSeller && derived !== expectedSeller)) {
                  await clearWalletKey(user.id);
                  pk = null;
                }
              }
              if (!pk) {
                const entered = window.prompt("Paste your Vouch wallet private key (0x…) once to sign the approval. It stays on this device and in your Telegram cloud.");
                if (!entered) { setBusy(approve, false); return; }
                pk = entered.trim();
                if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) { toast("Invalid private key", "error"); setBusy(approve, false); return; }
                const derivedPasted = await deriveLockArgsFromPk(pk);
                const expectedSellerNow = (deal.sellerLockHash ?? "").toLowerCase();
                if (derivedPasted && expectedSellerNow && derivedPasted !== expectedSellerNow) {
                  toast("That private key does not match the seller CKB address on this deal.", "error");
                  setBusy(approve, false);
                  return;
                }
                await setStoredPkAsync(pk);
              }
              let ccc: any;
              try {
                // @ts-ignore
                const mod: any = await import("https://esm.sh/@ckb-ccc/core@1.24.0");
                ccc = mod.ccc ?? mod.default?.ccc ?? mod.default;
              } catch { toast("Could not load the CKB library", "error"); setBusy(approve, false); return; }
              const client = new ccc.ClientPublicTestnet({ url: "https://testnet.ckb.dev" });
              const signer = new ccc.SignerCkbPrivateKey(client, pk);
              const signature = await signer.signMessageRaw(challenge.message);
              const sig = signature.startsWith("0x") ? signature : "0x" + signature;
              await api.approveRelease(deal.id, sig);
              haptic.success();
              toast("Release approved. The buyer can now release.", "success");
              await refresh();
            } catch (error) {
              setBusy(approve, false);
              toast(messageOf(error), "error");
            }
          })();
        });
      }
      return el("section", { class: "card deal-card" }, [
        el("div", { class: "deal-funded-confirmed" }, [
          el("span", { class: "deal-icon-green", html: icons.check }),
          el("span", { text: "Funding confirmed" })
        ]),
        el("div", { class: "deal-amount" }, [
          document.createTextNode(amountRusd()),
          el("span", { class: "deal-amount-unit", text: "CKB" })
        ]),
        el("span", { class: "deal-pill", text: "Payout step" }),
        el("div", { class: "deal-invoice-label", text: "Payout mode" }),
        el("p", { class: "muted small", text: "Fiber required: the seller must log in again to receive a Fiber identity before payout." }),
        el("p", { class: "muted small", text: approved ? "You have approved the release. The buyer can release now." : "Approve the release so the buyer can release the escrow to you." }),
        approve
      ]);
    }
    const input = el("input", { class: "deal-input", attrs: { placeholder: "fibt1…", autocomplete: "off", spellcheck: "false" } });
    sellerInvoiceInput = input;
    if (deal.invoiceSubmitted) {
      return el("section", { class: "card deal-card" }, [
        el("div", { class: "deal-funded-confirmed" }, [
          el("span", { class: "deal-icon-green", html: icons.check }),
          el("span", { text: "Funding confirmed" })
        ]),
        el("div", { class: "deal-amount" }, [
          document.createTextNode(amountRusd()),
          el("span", { class: "deal-amount-unit", text: "CKB" })
        ]),
        el("span", { class: "deal-pill", text: "Payout step" }),
        el("div", { class: "deal-invoice-label", text: "Your Fiber payout invoice" }),
        el("p", { class: "muted small", text: "Verified invoice on file. Buyer can release." })
      ]);
    }
    return el("section", { class: "card deal-card" }, [
      el("div", { class: "deal-funded-confirmed" }, [
        el("span", { class: "deal-icon-green", html: icons.check }),
        el("span", { text: "Funding confirmed" })
      ]),
      el("div", { class: "deal-amount-row" }, [
        el("div", { class: "deal-amount" }, [
          document.createTextNode(amountRusd()),
          el("span", { class: "deal-amount-unit", text: "CKB" })
        ]),
        el("span", { class: "deal-pill", text: "Payout step" })
      ]),
      el("div", { class: "deal-invoice-label", text: "Your Fiber payout invoice" }),
      input,
      el("p", { class: "muted small", text: "Starts with fibt1 on CKB testnet. Buyer releases after delivery." }),
      el("div", { class: "divider" }),
      el("details", { class: "deal-disclosure" }, [
        el("summary", { class: "deal-disclosure-summary" }, [
          el("span", { text: "Release & payout rules" }),
          el("span", { class: "chevron", html: icons.chevron })
        ]),
        el("div", { class: "deal-disclosure-body" }, [
          el("p", { text: "Submit a verified Fiber invoice before the buyer releases. Payment goes to your wallet over Fiber." })
        ])
      ])
    ]);
  };

  const invoiceCard = (): HTMLElement => {
    if (deal.invoiceSubmitted) {
      return el("section", { class: "card" }, [
        el("div", { class: "card-title" }, [el("h2", { text: "Fiber invoice" }), el("span", { class: "chip chip-funded", text: "Verified" })]),
        el("p", { class: "muted small", text: "Amount and payee key match this deal. The buyer can now release over Fiber." })
      ]);
    }
    if (isSeller) {
      return invoiceCardSeller();
    }
    return el("section", { class: "card" }, [
      el("h2", { text: "Seller payout details" }),
      el("p", { class: "muted small", text: "The seller must submit a verified Fiber invoice before the buyer can release." })
    ]);
  };

  const releaseCard = (): HTMLElement => {
    const card = el("section", { class: "card" }, [
      el("h2", { text: "Release and payout" }),
      el("p", { class: "muted small", text: "A release needs the buyer plus the platform signature over the deal challenge. Payment goes to the seller over Fiber." })
    ]);
    if (isBuyer) {
      card.append(button("Review and release", () => void openReleaseSheet(), "primary"));
    } else {
      card.append(el("p", { class: "muted small", text: "Waiting for the buyer to sign the release. The platform co-signs and pays over Fiber." }));
    }
    card.append(button("Open a dispute", () => void openDisputeSheet(), "danger"));
    return card;
  };

  const disputeCard = (): HTMLElement => {
    const card = el("section", { class: "card" }, [
      el("div", { class: "card-title" }, [el("h2", { text: "Dispute" }), stateChip("DISPUTED")]),
      el("p", { class: "muted small", text: deal.dispute?.reason ?? "A dispute is open on this deal." }),
      el("div", { class: "kv" }, [el("span", { class: "k", text: "Opened by" }), el("span", { class: "v", text: deal.dispute?.openedById === deal.buyerId ? "buyer" : "seller" })]),
      el("div", { class: "kv" }, [el("span", { class: "k", text: "Timeout block" }), el("span", { class: "v mono", text: deal.escrowTimeoutBlock })]),
      el("div", { class: "kv" }, [el("span", { class: "k", text: "Refund" }), el("span", { class: "v", text: "Arbiter now, or automatic " + countdown(deal.timeoutAt) })])
    ]);
    if (deal.dispute?.pendingResolution) {
      card.append(banner("info", "Resolution submitted", "Waiting for CKB confirmation of the " + deal.dispute.pendingResolution.toLowerCase() + "."));
    }
    return card;
  };

  const arbiterCard = (): HTMLElement | null => {
    if (!session().user.isArbiter || deal.state !== "DISPUTED") return null;
    const buyer = signatureField("Buyer signature", "Required for a release resolution");
    const coSigner = signatureField("Platform (or seller) signature", "Second signature for a release");
    const release = el("button", { class: "btn btn-primary btn-block", text: "Resolve: release to seller" });
    const refund = el("button", { class: "btn btn-danger btn-block", text: "Resolve: refund buyer" });
    release.addEventListener("click", () => {
      void (async () => {
        if (!isSignature(buyer.input.value) || !isSignature(coSigner.input.value)) {
          toast("Both signatures are required for a release resolution", "error");
          return;
        }
        if (webAuthnSupported()) { try { await api.verifyPasskey(); } catch (e) { toast(messageOf(e), "error"); return; } }
        setBusy(release, true, "Submitting…");
        try {
          await api.resolveDispute(deal.id, "RELEASE", {
            buyerSignature: buyer.input.value.trim(),
            platformSignature: coSigner.input.value.trim()
          });
          toast("Release resolution submitted", "success");
          await refresh();
        } catch (error) {
          setBusy(release, false);
          toast(messageOf(error), "error");
        }
      })();
    });
    refund.addEventListener("click", () => {
      void (async () => {
        try {
          const challenge = await api.refundChallenge(deal.id);
          const sheet = openSheet({ title: "Refund the buyer", subtitle: money(deal.amountUsd) + " CKB back to the buyer" });
          const platform = signatureField("Platform signature", "Sign the refund challenge with the arbiter key");
          const submit = el("button", { class: "btn btn-danger btn-block", text: "Submit refund" });
          submit.addEventListener("click", () => {
            void (async () => {
              if (!isSignature(platform.input.value)) {
                toast("The platform signature must be 0x + 130 hex characters", "error");
                return;
              }
              if (webAuthnSupported()) { try { await api.verifyPasskey(); } catch (e) { toast(messageOf(e), "error"); setBusy(submit, false); return; } }
              setBusy(submit, true, "Submitting…");
              try {
                await api.resolveDispute(deal.id, "REFUND", { platformSignature: platform.input.value.trim() });
                haptic.success();
                sheet.close();
                toast("Refund submitted — waiting for CKB confirmation", "success");
                await refresh();
              } catch (error) {
                setBusy(submit, false);
                toast(messageOf(error), "error");
              }
            })();
          });
          sheet.body.append(
            banner("info", "Immediate refund", "The contract accepts an arbiter-signed refund without waiting for the timeout block."),
            el("p", { class: "muted small", text: "Sign this exact text in the platform wallet. The refund returns the CKB to the buyer." }),
            el("div", { class: "address", text: challenge.message }),
            el("button", { class: "btn btn-secondary btn-block", text: "Copy challenge", on: { click: () => void copy(challenge.message, "Challenge copied") } }),
            platform.node,
            submit
          );
        } catch (error) {
          toast(messageOf(error), "error");
        }
      })();
    });
    return el("section", { class: "card stack" }, [
      el("div", { class: "card-title" }, [el("h2", { text: "Arbiter resolution" }), el("span", { class: "chip chip-disputed", text: "Action needed" })]),
      el("p", { class: "muted small", text: "Release needs the buyer plus one co-signature. Refund needs only the arbiter signature and settles immediately." }),
      el("button", {
        class: "btn btn-soft btn-block",
        text: "Copy platform release challenge",
        on: { click: () => void (async () => {
          try {
            await copy((await api.releaseChallenge(deal.id, "platform")).message, "Platform challenge copied");
          } catch (error) {
            toast(messageOf(error), "error");
          }
        })() }
      }),
      buyer.node,
      coSigner.node,
      release,
      refund
    ]);
  };

  const payoutCard = (): HTMLElement => {
    const confirmed = Boolean(deal.payoutConfirmedAt);
    const card = el("section", { class: "card" }, [
      el("div", { class: "card-title" }, [
        el("h2", { text: confirmed ? "Seller paid" : "Fiber payout in flight" }),
        el("span", { class: "chip " + (confirmed ? "chip-released" : "chip-awaiting_fund"), text: confirmed ? "Confirmed" : "Pending" })
      ]),
      el("p", { class: "muted small", text: confirmed
        ? "Fiber reported Success. A verifiable receipt is available."
        : "The release is confirmed on CKB. The platform is paying the seller's verified invoice over Fiber; this can retry." }),
      deal.payoutPaymentHash ? hashRow("Fiber payment", deal.payoutPaymentHash) : null
    ].filter(Boolean) as HTMLElement[]);
    if (deal.payoutAttempts > 0 && !confirmed) {
      card.append(banner("warn", "Retrying payout", "Attempt " + deal.payoutAttempts + ". If the automatic budget runs out, an operator reviews it."));
    }
    if (!confirmed) {
      const retry = el("button", { class: "btn btn-secondary btn-block", text: "Retry Fiber payout" });
      retry.addEventListener("click", () => {
        void (async () => {
          setBusy(retry, true, "Retrying…");
          try {
            await api.retryPayout(deal.id);
            toast("Payout retry enqueued", "success");
            await refresh();
          } catch (error) {
            setBusy(retry, false);
            toast(messageOf(error), "error");
          }
        })();
      });
      card.append(retry);
    }
    if (confirmed) {
      card.append(button("View receipt", () => navigate("/receipt/" + deal.id), "primary"));
    }
    // Fiber network transaction history
    const history = el("div", { class: "stack" }, []);
    history.append(el("h3", { class: "muted small", text: "Fiber network transaction history" }));
    // Only show payments that belong to this deal. When a payout succeeded,
    // failed attempts from earlier retries are hidden so the history reflects
    // the final outcome.
    const relevantPayments = deal.payoutPaymentHash
      ? fiberPayments.filter((p) => String(p.paymentHash).toLowerCase() === String(deal.payoutPaymentHash).toLowerCase())
      : fiberPayments.filter((p) => String(p.status).toLowerCase() !== "failed" && String(p.status).toLowerCase() !== "cancelled");
    if (relevantPayments.length === 0) {
      history.append(el("p", { class: "muted small", text: deal.payoutPaymentHash ? "No payment record for this deal yet." : "No successful Fiber payments recorded on the hub node yet." }));
    } else {
      for (const p of relevantPayments) {
        const row = el("div", { class: "kv" }, [
          el("span", { class: "k mono small", text: String(p.paymentHash).slice(0, 12) + "…" }),
          el("span", { class: "v", text: String(p.status) + (p.failedError ? " · " + p.failedError : "") })
        ]);
        history.append(row);
      }
    }
    card.append(history);
    return card;
  };

  const orderContent = (): HTMLElement[] => {
    const nodes: HTMLElement[] = [];
    switch (deal.state) {
      case "DRAFT":
        nodes.push(el("section", { class: "card" }, [
          el("h2", { text: isBuyer ? "Set up escrow" : "Waiting for the buyer" }),
          el("p", { class: "muted small", text: isBuyer
            ? "Create a funding request to get the dedicated escrow address and exact amount."
            : "The buyer is preparing the escrow deposit. Nothing is funded yet." })
        ]));
        break;
      case "AWAITING_FUND":
        if (paymentSent || paymentTxHash || fundingTxHash) {
          nodes.push(banner("success", "Payment sent ✓", "Waiting for 6 CKB confirmations. The deal moves to Funded automatically."));
        } else {
          nodes.push(fundingCard());
        }
        nodes.push(networkCard());
        break;
      case "FUNDED":
        if (isBuyer) {
          nodes.push(fundedBuyerCard());
        } else {
          nodes.push(invoiceCardSeller());
        }
        break;
      case "DISPUTED": {
        nodes.push(disputeCard());
        const arbiter = arbiterCard();
        if (arbiter) nodes.push(arbiter);
        break;
      }
      case "RELEASED":
        nodes.push(payoutCard());
        break;
      case "REFUNDED":
        nodes.push(el("section", { class: "card" }, [
          el("h2", { text: "Refund confirmed" }),
          el("p", { class: "muted small", text: "The timeout refund returned the CKB to the buyer's CKB address." }),
          hashRow("CKB refund", deal.refundTxHash, deal.refundTxHash ? explorer(deal.refundTxHash) : undefined)
        ]));
        break;
    }
    if (deal.state === "RELEASED") {
      const proof = ((): HTMLElement | null => {
        const rows = proofRows();
        if (rows.length === 0) return null;
        return el("section", { class: "card" }, [
          el("div", { class: "card-title" }, [el("h2", { text: "Proof" })]),
          ...rows
        ]);
      })();
      if (proof) nodes.push(proof);
    }
    return nodes;
  };

  const chatContent = (): HTMLElement => {
    const list = el("div", { class: "chat" });
    for (const message of messages) {
      const mine = message.senderId === user.id;
      const isSystem = message.kind !== "TEXT";
      if (isSystem) {
        const node = el("div", { class: "bubble bubble-system" }, []);
        if (/escrow locked/i.test(message.body)) {
          node.append(el("span", { class: "bubble-system-icon", html: icons.check }));
        }
        node.append(document.createTextNode(message.body));
        list.append(node);
      } else {
        list.append(el("div", {
          class: "bubble " + (mine ? "bubble-mine" : "bubble-theirs"),
          text: message.body
        }));
      }
    }
    if (messages.length === 0) {
      list.append(el("p", { class: "muted small center", text: "No messages yet. Say hello or share delivery details." }));
    }
    const composer = el("textarea", { attrs: { placeholder: "Message the other party…", maxlength: 4000, rows: 1 } });
    composer.value = draft;
    composer.addEventListener("input", () => { draft = composer.value; });
    const send = el("button", { class: "btn btn-primary", text: "Send" });
    const submit = (): void => {
      void (async () => {
        const body = composer.value.trim();
        if (!body) return;
        draft = "";
        composer.value = "";
        const local: Message = { id: "local-" + Date.now(), dealId: deal.id, senderId: user.id, body, kind: "TEXT", createdAt: new Date().toISOString() };
        messages.push(local);
        list.append(el("div", { class: "bubble bubble-mine", text: body }));
        list.scrollIntoView({ block: "end" });
        try {
          const saved = await api.sendMessage(deal.id, body);
          messages[messages.length - 1] = saved;
          haptic.success();
        } catch (error) {
          messages = messages.filter((message) => message.id !== local.id);
          composer.value = body;
          draft = body;
          toast(messageOf(error), "error");
        }
      })();
    };
    send.addEventListener("click", submit);
    composer.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        submit();
      }
    });
    const quick = el("div", { class: "quick-replies" }, [
      "What's the delivery time?",
      "Invoice sent",
      "Please confirm"
    ].map((text) => el("button", {
      class: "quick",
      text,
      on: { click: () => { draft = text; composer.value = text; composer.focus(); } }
    })));
    return el("section", { class: "card" }, [list, quick, el("div", { class: "composer" }, [el("div", { class: "grow" }, [composer]), send])]);
  };

  const actionBar = (): HTMLElement | null => {
    if (tab !== "order") return null;
    if (deal.state === "AWAITING_FUND" && isBuyer) {
      if (paymentSent || paymentTxHash || fundingTxHash) {
        return null;
      }
      const buttons: HTMLElement[] = [];
      const autoPay = el("button", {
        class: "btn btn-primary btn-block",
        text: "Pay from my Vouch wallet",
        attrs: { type: "button" },
        on: { click: (event: Event) => {
          const btn = event.currentTarget as HTMLButtonElement;
          setBusy(btn, true, "Paying…");
          void autoFund().finally(() => setBusy(btn, false));
        } }
      });
      buttons.push(autoPay);
      const acknowledge = el("button", {
        class: "btn btn-secondary btn-block",
        attrs: { type: "button", ...(acknowledgedFunding ? { disabled: true } : {}) },
        on: {
          click: () => {
            acknowledgedFunding = true;
            paymentSent = true;
            writePaymentState(true, paymentTxHash ?? fundingTxHash);
            haptic.success();
            toast("Watching the CKB network for your deposit", "info");
            paint();
          }
        }
      });
      acknowledge.innerHTML = icons.check + "<span>" + (acknowledgedFunding ? "Watching for confirmations…" : "I've sent the CKB manually") + "</span>";
      buttons.push(acknowledge);
      return el("div", { class: "action-bar" }, buttons);
    }
    if (deal.state === "DRAFT" && isBuyer) {
      const setup = el("button", { class: "btn btn-primary btn-block", text: "Get funding instructions", attrs: { type: "button" } });
      setup.addEventListener("click", () => {
        void (async () => {
          setBusy(setup, true, "Preparing…");
          try {
            await api.requestPayment(deal.id, paymentKey());
            haptic.success();
            await refresh();
          } catch (error) {
            setBusy(setup, false);
            toast(messageOf(error), "error");
          }
        })();
      });
      return el("div", { class: "action-bar" }, [setup]);
    }
    if (deal.state === "FUNDED" && isBuyer) {
      return el("div", { class: "action-bar" }, [
        el("button", { class: "btn btn-primary btn-block", text: "Review & release", attrs: { type: "button" }, on: { click: () => void openReleaseSheet() } }),
        el("button", { class: "btn btn-ghost btn-block deal-dispute-link", text: "Open a dispute", attrs: { type: "button" }, on: { click: () => void openDisputeSheet() } })
      ]);
    }
    if (deal.state === "FUNDED" && isSeller && !deal.invoiceSubmitted && Boolean(deal.seller.fiberPubkey)) {
      const submit = el("button", { class: "btn btn-primary btn-block", text: "Verify & submit invoice", attrs: { type: "button" } });
      submit.addEventListener("click", () => {
        void (async () => {
          const val = sellerInvoiceInput?.value.trim() ?? "";
          if (val.length < 20) {
            toast("Paste a complete Fiber invoice", "error");
            return;
          }
          setBusy(submit, true, "Verifying…");
          try {
            await api.submitInvoice(deal.id, val);
            haptic.success();
            toast("Invoice verified", "success");
            await refresh();
          } catch (error) {
            setBusy(submit, false);
            toast(messageOf(error), "error");
          }
        })();
      });
      return el("div", { class: "action-bar" }, [
        submit,
        el("button", { class: "btn btn-ghost btn-block deal-dispute-link", text: "Open a dispute", attrs: { type: "button" }, on: { click: () => void openDisputeSheet() } })
      ]);
    }
    return null;
  };

  const paint = (): void => {
    const tabs = el("div", { class: "segmented deal-tabs", attrs: { role: "tablist" } }, [
      el("button", {
        class: "seg",
        text: "Order",
        attrs: { type: "button", role: "tab", "aria-selected": String(tab === "order") },
        on: { click: () => { tab = "order"; paint(); } }
      }),
      el("button", {
        class: "seg",
        attrs: { type: "button", role: "tab", "aria-selected": String(tab === "chat") },
        on: { click: () => { tab = "chat"; paint(); } }
      }, [el("span", { text: "Chat" })])
    ]);

    const body = tab === "order" ? orderContent() : [chatContent()];
    const bar = actionBar();
    host.replaceChildren(el("div", { class: "deal-view" }, [
      el("div", { class: "deal-progress" }, [progressBar(), stateRow()]),
      tabs,
      ...body,
      ...(bar ? [bar] : [])
    ]));
  };

  if (deal.state === "AWAITING_FUND") {
    void (async () => {
      try {
        const result = await api.checkFunding(id);
        let changed = false;
        if (result.txHash && result.txHash !== (paymentTxHash ?? fundingTxHash)) {
          paymentTxHash = result.txHash;
          fundingTxHash = result.txHash;
          paymentSent = true;
          acknowledgedFunding = true;
          writePaymentState(true, result.txHash);
          changed = true;
        }
        if (typeof result.confirmations === "number" && result.confirmations !== fundingConfirmations) {
          fundingConfirmations = result.confirmations;
          changed = true;
        }
        if (result.funded) {
          await refresh();
          return;
        }
        if (changed) paint();
      } catch {
        // ignore
      }
    })();
  }

  syncHeader();
  paint();

  const timer = window.setInterval(() => {
    if (closed || document.visibilityState !== "visible") return;
    void (async () => {
      try {
        if (deal.state === "AWAITING_FUND") {
          try {
            const result = await api.checkFunding(id);
            let changed = false;
            if (typeof result.confirmations === "number" && result.confirmations !== fundingConfirmations) {
              fundingConfirmations = result.confirmations;
              changed = true;
            }
            if (result.txHash && result.txHash !== (paymentTxHash ?? fundingTxHash)) {
              fundingTxHash = result.txHash;
              if (!paymentTxHash) paymentTxHash = result.txHash;
              if (!paymentSent) {
                paymentSent = true;
                writePaymentState(true, result.txHash);
              }
              changed = true;
            }
            if (result.funded) {
              const fresh = await api.deal(id);
              deal = fresh;
              paymentSent = false;
              paymentTxHash = null;
              fundingConfirmations = null;
              fundingTxHash = null;
              writePaymentState(false, null);
              syncHeader();
              paint();
              return;
            }
            if (changed) paint();
          } catch {
            // ignore; fall through to normal poll
          }
        }
        const fresh = await api.deal(id);
        if (fresh.updatedAt !== deal.updatedAt || fresh.state !== deal.state) {
          deal = fresh;
          if (deal.state === "FUNDED" || deal.state === "RELEASED" || deal.state === "REFUNDED") {
            paymentSent = false;
            paymentTxHash = null;
            writePaymentState(false, null);
          }
          syncHeader();
          paint();
          return;
        }
        if (tab === "chat") {
          const page = await api.messages(id);
          if (page.items.length !== messages.length) {
            messages = page.items;
            paint();
          }
        }
      } catch {
        // Polling failures stay silent; the next tick retries.
      }
    })();
  }, 7000);

  registerCleanup(() => {
    closed = true;
    window.clearInterval(timer);
  });
};