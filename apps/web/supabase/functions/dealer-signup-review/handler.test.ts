import assert from "node:assert/strict";
import test from "node:test";

import {
  handleDealerSignupReview,
  type DealerSignupReviewActor,
  type DealerSignupReviewDeps,
  type DealerSignupReviewEmail,
  type DealerSignupReviewStore,
} from "./handler.ts";
import type {
  DealerSignupApprovalResult,
  DealerSignupPaymentConfirmationResult,
  DealerSignupReviewApplication,
  DealerSignupSlipRejectionResult,
} from "../_shared/dealer-signup-review.ts";
import type { DealerSignupPaymentSettings } from "../_shared/dealer-signup-payment.ts";
import type { DealerContractInput } from "../_shared/dealer-signup-contract.ts";

const APP_ID = "11111111-1111-4111-8111-111111111111";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\nsigned contract\n%%EOF");

function application(
  overrides: Partial<DealerSignupReviewApplication> = {},
): DealerSignupReviewApplication {
  return {
    id: APP_ID,
    application_code: "DLM-20261103-0001",
    status: "manual_review",
    applicant_name: "Nguyễn Thị Hồng",
    cccd: "079123456789",
    cccd_valid_until: "2035-06-30",
    phone: "0909123456",
    email: "hong@example.test",
    business_name: "Hộ kinh doanh Bánh mì Hồng",
    address_text: "12 Lê Lợi, Phường Bến Thành, Quận 1, TP.HCM",
    contract_address_text: null,
    crm_customer_id: null,
    contract_draft_path: null,
    contract_signed_path: null,
    slip_storage_path: null,
    slip_token_expires_at: null,
    reviewed_at: null,
    ...overrides,
  };
}

class MemoryStore implements DealerSignupReviewStore {
  app: DealerSignupReviewApplication | null = application();
  approvalCalls: Parameters<DealerSignupReviewStore["approve"]>[0][] = [];
  approvalResult: DealerSignupApprovalResult | null = null;
  draftCalls: Array<{ id: string; path: string }> = [];
  contractAddressCalls: Array<{ id: string; contractAddressText: string }> = [];
  signedCalls: Array<{ id: string; path: string; uploadedBy: string }> = [];
  rejectCalls: Array<{ id: string; reviewerId: string; reason: string }> = [];
  lastErrors: Array<{ id: string; code: string }> = [];
  rotated: Array<{ id: string; hash: string; expiresAt: string }> = [];
  confirmCalls: Array<{ id: string; reviewerId: string }> = [];
  rejectSlipCalls: Array<{
    id: string;
    reviewerId: string;
    reason: string;
    newTokenHash: string;
    expiresAt: string;
  }> = [];
  paymentSettings: DealerSignupPaymentSettings | null = null;
  savedPaymentSettings: DealerSignupPaymentSettings[] = [];
  confirmResult: DealerSignupPaymentConfirmationResult | null = null;
  rejectSlipResult: DealerSignupSlipRejectionResult | null = null;

  async getApplication(id: string) {
    return this.app?.id === id ? this.app : null;
  }

  async approve(input: Parameters<DealerSignupReviewStore["approve"]>[0]) {
    this.approvalCalls.push(input);
    if (this.approvalResult) return this.approvalResult;
    return {
      application_id: input.applicationId,
      application_code: "DLM-20261103-0001",
      status: "approved_waiting_slip",
      crm_customer_id: "crm-customer-1",
      already_approved: false,
    };
  }

  async setContractDraft(id: string, path: string) {
    this.draftCalls.push({ id, path });
    if (this.app) this.app.contract_draft_path = path;
  }

  async setContractAddress(id: string, contractAddressText: string) {
    this.contractAddressCalls.push({ id, contractAddressText });
    if (this.app) this.app.contract_address_text = contractAddressText;
  }

  async setSignedContract(id: string, path: string, uploadedBy: string) {
    this.signedCalls.push({ id, path, uploadedBy });
  }

  async reject(id: string, reviewerId: string, reason: string) {
    this.rejectCalls.push({ id, reviewerId, reason });
  }

  async setLastError(id: string, code: string) {
    this.lastErrors.push({ id, code });
  }

  async rotateSlipToken(id: string, hash: string, expiresAt: string) {
    this.rotated.push({ id, hash, expiresAt });
  }

  async confirmPayment(id: string, reviewerId: string) {
    this.confirmCalls.push({ id, reviewerId });
    if (this.confirmResult) return this.confirmResult;
    if (this.app) {
      this.app.status = "active";
      this.app.crm_customer_id = this.app.crm_customer_id ?? "crm-customer-1";
    }
    return {
      application_id: id,
      application_code: "DLM-20261103-0001",
      status: "active",
      crm_customer_id: "crm-customer-1",
      already_active: false,
      payment_confirmed_at: "2026-11-03T03:00:00.000Z",
    };
  }

  async rejectSlip(
    id: string,
    reviewerId: string,
    reason: string,
    newTokenHash: string,
    expiresAt: string,
  ) {
    this.rejectSlipCalls.push({ id, reviewerId, reason, newTokenHash, expiresAt });
    if (this.rejectSlipResult) return this.rejectSlipResult;
    if (this.app) {
      this.app.status = "approved_waiting_slip";
      this.app.slip_token_expires_at = expiresAt;
    }
    return {
      application_id: id,
      application_code: "DLM-20261103-0001",
      status: "approved_waiting_slip",
      slip_reject_reason: reason,
      slip_expires_at: expiresAt,
    };
  }

  async loadPaymentSettings() {
    return this.paymentSettings;
  }

  async savePaymentSettings(settings: DealerSignupPaymentSettings) {
    this.paymentSettings = settings;
    this.savedPaymentSettings.push(settings);
  }
}

const OWNER: DealerSignupReviewActor = {
  userId: "user-owner",
  isOwner: true,
  crmView: true,
  crmEdit: true,
  accountingEdit: true,
  paymentRequestsEdit: false,
};

const CRM_VIEW: DealerSignupReviewActor = {
  userId: "user-view",
  isOwner: false,
  crmView: true,
  crmEdit: false,
  accountingEdit: false,
  paymentRequestsEdit: false,
};

const ACCOUNTING: DealerSignupReviewActor = {
  userId: "user-accounting",
  isOwner: false,
  crmView: false,
  crmEdit: false,
  accountingEdit: true,
  paymentRequestsEdit: false,
};

const PAYMENT_REQUESTS: DealerSignupReviewActor = {
  userId: "user-payment-requests",
  isOwner: false,
  crmView: false,
  crmEdit: false,
  accountingEdit: false,
  paymentRequestsEdit: true,
};

function makeDeps(
  store: MemoryStore,
  overrides: Partial<DealerSignupReviewDeps> = {},
): DealerSignupReviewDeps & {
  mails: DealerSignupReviewEmail[];
  pdfInputs: DealerContractInput[];
  uploads: Array<{ path: string; bytes: Uint8Array; contentType: string }>;
} {
  const mails: DealerSignupReviewEmail[] = [];
  const pdfInputs: DealerContractInput[] = [];
  const uploads: Array<{ path: string; bytes: Uint8Array; contentType: string }> = [];

  return {
    authenticate: async () => OWNER,
    store,
    buildContractPdf: async (input) => {
      pdfInputs.push(input);
      return PDF_BYTES;
    },
    loadContractAssets: async () => ({ regular: new Uint8Array([1]), bold: new Uint8Array([2]) }),
    uploadDocument: async (path, bytes, contentType) => {
      uploads.push({ path, bytes, contentType });
    },
    createSignedUrl: async (path) => `https://storage.test/${path}?token=signed`,
    sendEmail: async (email) => {
      mails.push(email);
      return { id: `mail-${mails.length}` };
    },
    now: () => new Date("2026-11-03T03:00:00.000Z"),
    env: () => undefined,
    logger: () => {},
    mails,
    pdfInputs,
    uploads,
    ...overrides,
  } as DealerSignupReviewDeps & {
    mails: DealerSignupReviewEmail[];
    pdfInputs: DealerContractInput[];
    uploads: Array<{ path: string; bytes: Uint8Array; contentType: string }>;
  };
}

function post(action: string, body: Record<string, unknown> = {}): Request {
  return new Request(`https://example.test/dealer-signup-review?action=${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: "Bearer test-jwt" },
    body: JSON.stringify(body),
  });
}

function uploadRequest(form: FormData): Request {
  return new Request(
    "https://example.test/dealer-signup-review?action=upload_signed_contract",
    {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
      body: form,
    },
  );
}

test("manual approval creates one customer, one PDF and one congratulations email", async () => {
  const store = new MemoryStore();
  const deps = makeDeps(store);

  const response = await handleDealerSignupReview(post("approve", { application_id: APP_ID }), deps);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.status, "approved_waiting_slip");
  assert.equal(body.crm_customer_id, "crm-customer-1");
  assert.equal(body.dealer_onboarding_status, "waiting_slip");
  assert.equal(body.contract_ready, true);
  assert.equal(body.email_sent, true);

  assert.equal(store.approvalCalls.length, 1);
  assert.equal(store.approvalCalls[0].mode, "manual");
  assert.equal(store.approvalCalls[0].reviewerId, "user-owner");
  assert.match(store.approvalCalls[0].slipTokenHash, /^[0-9a-f]{64}$/);

  assert.equal(deps.pdfInputs.length, 1);
  assert.equal(deps.pdfInputs[0].applicant_name, "Nguyễn Thị Hồng");
  assert.equal(deps.pdfInputs[0].business_name, "Hộ kinh doanh Bánh mì Hồng");
  assert.equal(deps.pdfInputs[0].cccd, "079123456789");
  assert.equal(deps.pdfInputs[0].cccd_valid_until, "2035-06-30");
  assert.equal(deps.pdfInputs[0].phone, "0909123456");
  assert.equal(deps.pdfInputs[0].email, "hong@example.test");
  assert.equal(deps.pdfInputs[0].contract_date, "2026-11-03");

  assert.equal(deps.uploads.length, 1);
  assert.equal(deps.uploads[0].path, `${APP_ID}/contract-draft.pdf`);
  assert.equal(deps.uploads[0].contentType, "application/pdf");
  assert.equal(store.draftCalls.length, 1);

  assert.equal(deps.mails.length, 1);
  assert.equal(deps.mails[0].to, "hong@example.test");
  assert.ok(deps.mails[0].subject.includes("DLM-20261103-0001"));
  assert.ok(deps.mails[0].text.includes("dai-ly-moi/bank-slip?token="));
});

test("approval sends the slip-link email before building the contract", async () => {
  const store = new MemoryStore();
  const events: string[] = [];
  const deps = makeDeps(store, {
    sendEmail: async (email) => {
      events.push("email");
      deps.mails.push(email);
      return { id: "mail-1" };
    },
    buildContractPdf: async (input) => {
      events.push("pdf");
      deps.pdfInputs.push(input);
      return PDF_BYTES;
    },
  });

  const response = await handleDealerSignupReview(post("approve", { application_id: APP_ID }), deps);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.email_sent, true);
  assert.equal(body.contract_ready, true);
  assert.deepEqual(events, ["email", "pdf"]);
});

test("a failing contract build still returns approval success with the email link sent", async () => {
  const store = new MemoryStore();
  const deps = makeDeps(store, {
    buildContractPdf: async () => {
      throw Object.assign(new Error("worker limit"), { code: "worker_limit" });
    },
  });

  const response = await handleDealerSignupReview(post("approve", { application_id: APP_ID }), deps);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.status, "approved_waiting_slip");
  assert.equal(body.contract_ready, false);
  assert.equal(body.email_sent, true);
  assert.equal(body.contract_error_code, "worker_limit");
  assert.equal(deps.mails.length, 1);
  assert.equal(deps.uploads.length, 0);
  assert.equal(store.draftCalls.length, 0);
  assert.deepEqual(store.lastErrors, [{ id: APP_ID, code: "worker_limit" }]);
});

test("a failing email still builds and stores the contract", async () => {
  const store = new MemoryStore();
  const deps = makeDeps(store, {
    sendEmail: async () => {
      throw Object.assign(new Error("gmail unavailable"), { code: "gmail_unavailable" });
    },
  });

  const response = await handleDealerSignupReview(post("approve", { application_id: APP_ID }), deps);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.status, "approved_waiting_slip");
  assert.equal(body.email_sent, false);
  assert.equal(body.email_error_code, "gmail_unavailable");
  assert.equal(body.contract_ready, true);
  assert.equal(deps.pdfInputs.length, 1);
  assert.equal(deps.uploads.length, 1);
  assert.equal(store.draftCalls.length, 1);
  assert.deepEqual(store.lastErrors, [{ id: APP_ID, code: "gmail_unavailable" }]);
});

test("a failing error note does not turn a PDF failure into a 500", async () => {
  const store = new MemoryStore();
  store.setLastError = async () => {
    throw new Error("db down");
  };
  const deps = makeDeps(store, {
    buildContractPdf: async () => {
      throw Object.assign(new Error("worker limit"), { code: "worker_limit" });
    },
  });

  const response = await handleDealerSignupReview(post("approve", { application_id: APP_ID }), deps);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.contract_ready, false);
  assert.equal(body.email_sent, true);
});

test("approving an already approved application creates no second customer, PDF or email", async () => {
  const store = new MemoryStore();
  store.app = application({
    status: "approved_waiting_slip",
    crm_customer_id: "crm-customer-1",
    contract_draft_path: `${APP_ID}/contract-draft.pdf`,
  });
  const deps = makeDeps(store);

  const response = await handleDealerSignupReview(post("approve", { application_id: APP_ID }), deps);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.already_approved, true);
  assert.equal(body.contract_ready, true);
  assert.equal(store.approvalCalls.length, 0);
  assert.equal(deps.pdfInputs.length, 0);
  assert.equal(deps.uploads.length, 0);
  assert.equal(deps.mails.length, 0);
});

test("a concurrent approval reported by the RPC does not build or send another contract", async () => {
  const store = new MemoryStore();
  store.approvalResult = {
    application_id: APP_ID,
    application_code: "DLM-20261103-0001",
    status: "approved_waiting_slip",
    crm_customer_id: "crm-customer-other-request",
    already_approved: true,
  };
  const deps = makeDeps(store);

  const response = await handleDealerSignupReview(post("approve", { application_id: APP_ID }), deps);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.already_approved, true);
  assert.equal(deps.pdfInputs.length, 0);
  assert.equal(deps.uploads.length, 0);
  assert.equal(deps.mails.length, 0);
});

test("CRM view permission cannot approve or reject", async () => {
  const store = new MemoryStore();
  const deps = makeDeps(store, { authenticate: async () => CRM_VIEW });

  for (const action of ["approve", "reject", "regenerate_contract", "update_contract_address", "resend_slip_link"]) {
    const response = await handleDealerSignupReview(
      post(action, { application_id: APP_ID, reason: "x" }),
      deps,
    );
    assert.equal(response.status, 403, action);
    const body = await response.json();
    assert.equal(body.code, "forbidden");
  }

  assert.equal(store.approvalCalls.length, 0);
  assert.equal(store.rejectCalls.length, 0);
});

test("accounting can download and upload a signed contract; CRM view can only download", async () => {
  const store = new MemoryStore();
  store.app = application({
    status: "approved_waiting_slip",
    crm_customer_id: "crm-customer-1",
    contract_draft_path: `${APP_ID}/contract-draft.pdf`,
    contract_signed_path: `${APP_ID}/contract-signed-old.pdf`,
    slip_storage_path: `${APP_ID}/slip-old.pdf`,
  });

  const accountingDeps = makeDeps(store, { authenticate: async () => ACCOUNTING });
  const download = await handleDealerSignupReview(
    post("download", { application_id: APP_ID, kind: "contract_draft" }),
    accountingDeps,
  );
  assert.equal(download.status, 200);
  const downloadBody = await download.json();
  assert.equal(downloadBody.expires_in, 300);
  assert.ok(downloadBody.url.includes("contract-draft.pdf"));

  const form = new FormData();
  form.set("application_id", APP_ID);
  form.set("file", new File([PDF_BYTES], "signed.pdf", { type: "application/pdf" }));
  const upload = await handleDealerSignupReview(uploadRequest(form), accountingDeps);
  assert.equal(upload.status, 200);
  const uploadBody = await upload.json();
  assert.equal(uploadBody.kind, "contract_signed");
  assert.match(uploadBody.path, new RegExp(`^${APP_ID}/contract-signed-.+\\.pdf$`));
  assert.equal(store.signedCalls.length, 1);
  assert.equal(store.signedCalls[0].uploadedBy, "user-accounting");

  const viewDeps = makeDeps(store, { authenticate: async () => CRM_VIEW });
  const viewDownload = await handleDealerSignupReview(
    post("download", { application_id: APP_ID, kind: "slip" }),
    viewDeps,
  );
  assert.equal(viewDownload.status, 200);

  const viewForm = new FormData();
  viewForm.set("application_id", APP_ID);
  viewForm.set("file", new File([PDF_BYTES], "signed.pdf", { type: "application/pdf" }));
  const viewUpload = await handleDealerSignupReview(uploadRequest(viewForm), viewDeps);
  assert.equal(viewUpload.status, 403);
  assert.equal(store.signedCalls.length, 1);
});

test("a fake signed-contract file is rejected before any upload", async () => {
  const store = new MemoryStore();
  const deps = makeDeps(store);
  const form = new FormData();
  form.set("application_id", APP_ID);
  form.set("file", new File(["<?php echo 1; ?>"], "signed.pdf", { type: "application/pdf" }));

  const response = await handleDealerSignupReview(uploadRequest(form), deps);
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.code, "invalid_file_type");
  assert.equal(deps.uploads.length, 0);
  assert.equal(store.signedCalls.length, 0);
});

test("reject requires a reason and sends one email when valid", async () => {
  const store = new MemoryStore();
  const deps = makeDeps(store);

  const missing = await handleDealerSignupReview(post("reject", { application_id: APP_ID }), deps);
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, "reject_reason_required");
  assert.equal(store.rejectCalls.length, 0);
  assert.equal(deps.mails.length, 0);

  const tooLong = await handleDealerSignupReview(
    post("reject", { application_id: APP_ID, reason: "x".repeat(501) }),
    deps,
  );
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).code, "reject_reason_too_long");

  const ok = await handleDealerSignupReview(
    post("reject", { application_id: APP_ID, reason: "Ngoài bán kính cho phép" }),
    deps,
  );
  const body = await ok.json();
  assert.equal(ok.status, 200);
  assert.equal(body.status, "rejected_manual");
  assert.equal(body.email_sent, true);
  assert.equal(store.rejectCalls.length, 1);
  assert.equal(deps.mails.length, 1);
  assert.ok(deps.mails[0].text.includes("Ngoài bán kính cho phép"));
});

test("download returns 404 when the document is missing", async () => {
  const store = new MemoryStore();
  const deps = makeDeps(store);
  const response = await handleDealerSignupReview(
    post("download", { application_id: APP_ID, kind: "contract_signed" }),
    deps,
  );
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, "document_missing");
});

test("update_contract_address stores the address and regenerate uses it", async () => {
  const store = new MemoryStore();
  store.app = application({
    status: "approved_waiting_slip",
    crm_customer_id: "crm-customer-1",
    contract_draft_path: `${APP_ID}/contract-draft.pdf`,
  });
  const deps = makeDeps(store, { authenticate: async () => CRM_EDIT });
  const newAddress = "45 Nguyễn Trãi, Phường Bến Thành, Quận 1, TP.HCM";

  const response = await handleDealerSignupReview(
    post("update_contract_address", {
      application_id: APP_ID,
      contract_address_text: `  ${newAddress}  `,
    }),
    deps,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.application_id, APP_ID);
  assert.equal(body.contract_address_text, newAddress);
  assert.equal(body.contract_ready, true);
  assert.equal(store.contractAddressCalls.length, 1);
  assert.deepEqual(store.contractAddressCalls[0], {
    id: APP_ID,
    contractAddressText: newAddress,
  });
  // The action must not regenerate the PDF on its own.
  assert.equal(deps.pdfInputs.length, 0);

  const regenerated = await handleDealerSignupReview(
    post("regenerate_contract", { application_id: APP_ID }),
    deps,
  );
  assert.equal(regenerated.status, 200);
  assert.equal(deps.pdfInputs.length, 1);
  assert.equal(deps.pdfInputs[0].contract_address_text, newAddress);
  assert.equal(deps.pdfInputs[0].address_text, "12 Lê Lợi, Phường Bến Thành, Quận 1, TP.HCM");
});

test("update_contract_address reports contract_ready false when no draft exists", async () => {
  const store = new MemoryStore();
  store.app = application({ status: "manual_review" });
  const deps = makeDeps(store);

  const response = await handleDealerSignupReview(
    post("update_contract_address", {
      application_id: APP_ID,
      contract_address_text: "45 Nguyễn Trãi, Phường Bến Thành, Quận 1, TP.HCM",
    }),
    deps,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.contract_ready, false);
});

test("update_contract_address is denied to CRM view and rejects rejected applications", async () => {
  const store = new MemoryStore();
  store.app = application({
    status: "approved_waiting_slip",
    crm_customer_id: "crm-customer-1",
  });
  const viewDeps = makeDeps(store, { authenticate: async () => CRM_VIEW });
  const denied = await handleDealerSignupReview(
    post("update_contract_address", {
      application_id: APP_ID,
      contract_address_text: "45 Nguyễn Trãi, Phường Bến Thành, Quận 1, TP.HCM",
    }),
    viewDeps,
  );
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "forbidden");
  assert.equal(store.contractAddressCalls.length, 0);

  const deps = makeDeps(store);
  for (const status of ["rejected_manual", "rejected_too_close"] as const) {
    store.app = application({ status });
    const response = await handleDealerSignupReview(
      post("update_contract_address", {
        application_id: APP_ID,
        contract_address_text: "45 Nguyễn Trãi, Phường Bến Thành, Quận 1, TP.HCM",
      }),
      deps,
    );
    assert.equal(response.status, 409, status);
    assert.equal((await response.json()).code, "application_rejected");
  }
  assert.equal(store.contractAddressCalls.length, 0);
});

test("update_contract_address validates the address length", async () => {
  const store = new MemoryStore();
  store.app = application({ status: "approved_waiting_slip" });
  const deps = makeDeps(store);

  for (const value of [undefined, "1234", "   ", "x".repeat(501)]) {
    const response = await handleDealerSignupReview(
      post("update_contract_address", {
        application_id: APP_ID,
        contract_address_text: value,
      }),
      deps,
    );
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "invalid_contract_address");
  }
  assert.equal(store.contractAddressCalls.length, 0);
});

test("regenerate contract and resend slip link use one PDF/email without re-approving", async () => {
  const store = new MemoryStore();
  store.app = application({
    status: "approved_waiting_slip",
    crm_customer_id: "crm-customer-1",
    reviewed_at: "2026-11-02T03:00:00.000Z",
  });
  const deps = makeDeps(store);

  const regenerated = await handleDealerSignupReview(
    post("regenerate_contract", { application_id: APP_ID }),
    deps,
  );
  assert.equal(regenerated.status, 200);
  assert.equal(deps.pdfInputs.length, 1);
  assert.equal(deps.pdfInputs[0].contract_date, "2026-11-02");
  assert.equal(store.approvalCalls.length, 0);

  const resent = await handleDealerSignupReview(
    post("resend_slip_link", { application_id: APP_ID }),
    deps,
  );
  assert.equal(resent.status, 200);
  assert.equal((await resent.json()).email_sent, true);
  assert.equal(store.rotated.length, 1);
  assert.match(store.rotated[0].hash, /^[0-9a-f]{64}$/);
  assert.equal(deps.mails.length, 1);
  assert.equal(store.approvalCalls.length, 0);
});

const CRM_EDIT: DealerSignupReviewActor = {
  userId: "user-crm-edit",
  isOwner: false,
  crmView: true,
  crmEdit: true,
  accountingEdit: false,
  paymentRequestsEdit: false,
};

const PAYMENT_SETTINGS: DealerSignupPaymentSettings = {
  bank_name: "Ngân hàng TMCP Kỹ thương Việt Nam",
  bank_bin: "970407",
  account_number: "19001234567890",
  account_name: "HỘ KINH DOANH BÁNH MÌ BMQ",
  amount_vnd: 1_000_000,
  transfer_note_template: "BMQ {application_code}",
};

test("payment_requests edit or owner confirms a submitted slip and activates the dealer once", async () => {
  const store = new MemoryStore();
  store.app = application({
    status: "slip_submitted",
    crm_customer_id: "crm-customer-1",
  });
  const deps = makeDeps(store, { authenticate: async () => PAYMENT_REQUESTS });

  const response = await handleDealerSignupReview(
    post("confirm_payment", { application_id: APP_ID }),
    deps,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.status, "active");
  assert.equal(body.already_active, false);
  assert.equal(body.dealer_onboarding_status, "active");
  assert.equal(store.confirmCalls.length, 1);
  assert.equal(store.confirmCalls[0].reviewerId, "user-payment-requests");

  const ownerDeps = makeDeps(store, { authenticate: async () => OWNER });
  const owner = await handleDealerSignupReview(
    post("confirm_payment", { application_id: APP_ID }),
    ownerDeps,
  );
  assert.equal(owner.status, 200);
});

test("confirming an already active application is idempotent", async () => {
  const store = new MemoryStore();
  store.app = application({ status: "active", crm_customer_id: "crm-customer-1" });
  store.confirmResult = {
    application_id: APP_ID,
    application_code: "DLM-20261103-0001",
    status: "active",
    crm_customer_id: "crm-customer-1",
    already_active: true,
    payment_confirmed_at: "2026-11-03T03:00:00.000Z",
  };
  const deps = makeDeps(store, { authenticate: async () => OWNER });

  const response = await handleDealerSignupReview(
    post("confirm_payment", { application_id: APP_ID }),
    deps,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.already_active, true);
  assert.equal(body.status, "active");
  assert.equal(store.confirmCalls.length, 0);
});

test("confirm and reject_slip are denied to crm view/edit and accounting-only and require slip_submitted", async () => {
  const store = new MemoryStore();
  store.app = application({ status: "slip_submitted", crm_customer_id: "crm-customer-1" });

  for (const actor of [CRM_VIEW, CRM_EDIT, ACCOUNTING]) {
    const deps = makeDeps(store, { authenticate: async () => actor });
    for (const action of ["confirm_payment", "reject_slip"]) {
      const response = await handleDealerSignupReview(
        post(action, { application_id: APP_ID, reason: "x" }),
        deps,
      );
      assert.equal(response.status, 403, `${action}:${actor.userId}`);
      assert.equal((await response.json()).code, "forbidden");
    }
  }
  assert.equal(store.confirmCalls.length, 0);
  assert.equal(store.rejectSlipCalls.length, 0);

  store.app = application({ status: "approved_waiting_slip", crm_customer_id: "crm-customer-1" });
  const paymentRequestsDeps = makeDeps(store, { authenticate: async () => PAYMENT_REQUESTS });
  const wrongStatus = await handleDealerSignupReview(
    post("confirm_payment", { application_id: APP_ID }),
    paymentRequestsDeps,
  );
  assert.equal(wrongStatus.status, 409);
  assert.equal((await wrongStatus.json()).code, "application_not_slip_submitted");
});

test("confirm_payment and reject_slip allow owner or payment_requests edit only", async () => {
  const allowed = [
    { actor: OWNER, label: "owner" },
    { actor: PAYMENT_REQUESTS, label: "payment_requests_edit" },
  ];
  const denied = [
    { actor: ACCOUNTING, label: "accounting_only" },
    { actor: CRM_EDIT, label: "crm_edit" },
  ];

  for (const { actor, label } of allowed) {
    for (const action of ["confirm_payment", "reject_slip"] as const) {
      const store = new MemoryStore();
      store.app = application({ status: "slip_submitted", crm_customer_id: "crm-customer-1" });
      const deps = makeDeps(store, { authenticate: async () => actor });
      const response = await handleDealerSignupReview(
        post(action, { application_id: APP_ID, reason: "Số tiền chưa khớp" }),
        deps,
      );
      assert.equal(response.status, 200, `${label}:${action}`);
      if (action === "confirm_payment") {
        assert.equal(store.confirmCalls.length, 1, `${label}:${action}`);
        assert.equal(store.confirmCalls[0].reviewerId, actor.userId, `${label}:${action}`);
      } else {
        assert.equal(store.rejectSlipCalls.length, 1, `${label}:${action}`);
        assert.equal(store.rejectSlipCalls[0].reviewerId, actor.userId, `${label}:${action}`);
      }
    }
  }

  for (const { actor, label } of denied) {
    for (const action of ["confirm_payment", "reject_slip"] as const) {
      const store = new MemoryStore();
      store.app = application({ status: "slip_submitted", crm_customer_id: "crm-customer-1" });
      const deps = makeDeps(store, { authenticate: async () => actor });
      const response = await handleDealerSignupReview(
        post(action, { application_id: APP_ID, reason: "Số tiền chưa khớp" }),
        deps,
      );
      assert.equal(response.status, 403, `${label}:${action}`);
      assert.equal((await response.json()).code, "forbidden", `${label}:${action}`);
      assert.equal(store.confirmCalls.length, 0, `${label}:${action}`);
      assert.equal(store.rejectSlipCalls.length, 0, `${label}:${action}`);
    }
  }
});

test("reject_slip requires a reason, rotates the link and emails the customer", async () => {
  const store = new MemoryStore();
  store.app = application({ status: "slip_submitted", crm_customer_id: "crm-customer-1" });
  store.paymentSettings = PAYMENT_SETTINGS;
  const deps = makeDeps(store, { authenticate: async () => PAYMENT_REQUESTS });

  const missing = await handleDealerSignupReview(
    post("reject_slip", { application_id: APP_ID }),
    deps,
  );
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, "slip_reject_reason_required");
  assert.equal(store.rejectSlipCalls.length, 0);

  const tooLong = await handleDealerSignupReview(
    post("reject_slip", { application_id: APP_ID, reason: "x".repeat(501) }),
    deps,
  );
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).code, "slip_reject_reason_too_long");

  const ok = await handleDealerSignupReview(
    post("reject_slip", { application_id: APP_ID, reason: "Số tiền chưa khớp" }),
    deps,
  );
  const body = await ok.json();

  assert.equal(ok.status, 200);
  assert.equal(body.status, "approved_waiting_slip");
  assert.equal(body.dealer_onboarding_status, "waiting_slip");
  assert.equal(body.slip_reject_reason, "Số tiền chưa khớp");
  assert.equal(body.email_sent, true);
  assert.equal(store.rejectSlipCalls.length, 1);
  assert.match(store.rejectSlipCalls[0].newTokenHash, /^[0-9a-f]{64}$/);
  assert.equal(store.rejectSlipCalls[0].reviewerId, "user-payment-requests");
  assert.equal(deps.mails.length, 1);
  assert.equal(deps.mails[0].to, "hong@example.test");
  assert.ok(deps.mails[0].text.includes("Số tiền chưa khớp"));
  assert.ok(deps.mails[0].text.includes("dai-ly-moi/bank-slip?token="));
  assert.ok(deps.mails[0].text.includes("19001234567890"));
});

test("reject_slip refuses an application that is not awaiting payment confirmation", async () => {
  const store = new MemoryStore();
  store.app = application({ status: "active", crm_customer_id: "crm-customer-1" });
  const deps = makeDeps(store, { authenticate: async () => OWNER });

  const response = await handleDealerSignupReview(
    post("reject_slip", { application_id: APP_ID, reason: "x" }),
    deps,
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "application_not_slip_submitted");
  assert.equal(store.rejectSlipCalls.length, 0);
  assert.equal(deps.mails.length, 0);
});

test("only owner can read or update the transfer settings", async () => {
  const store = new MemoryStore();
  store.paymentSettings = PAYMENT_SETTINGS;

  for (const actor of [CRM_VIEW, CRM_EDIT, ACCOUNTING, PAYMENT_REQUESTS]) {
    const deps = makeDeps(store, { authenticate: async () => actor });
    const get = await handleDealerSignupReview(post("get_payment_settings"), deps);
    assert.equal(get.status, 403, `get:${actor.userId}`);
    const set = await handleDealerSignupReview(
      post("set_payment_settings", { payment_settings: PAYMENT_SETTINGS }),
      deps,
    );
    assert.equal(set.status, 403, `set:${actor.userId}`);
  }
  assert.equal(store.savedPaymentSettings.length, 0);

  const ownerDeps = makeDeps(store, { authenticate: async () => OWNER });
  const get = await handleDealerSignupReview(post("get_payment_settings"), ownerDeps);
  assert.equal(get.status, 200);
  assert.equal((await get.json()).payment_settings.account_number, "19001234567890");

  const invalid = await handleDealerSignupReview(
    post("set_payment_settings", {
      payment_settings: { ...PAYMENT_SETTINGS, bank_bin: "123" },
    }),
    ownerDeps,
  );
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "invalid_bank_bin");

  const saved = await handleDealerSignupReview(
    post("set_payment_settings", {
      payment_settings: { ...PAYMENT_SETTINGS, amount_vnd: "1.500.000" },
    }),
    ownerDeps,
  );
  assert.equal(saved.status, 200);
  assert.equal(store.savedPaymentSettings.length, 1);
  assert.equal(store.savedPaymentSettings[0].amount_vnd, 1_500_000);
});

test("approval email includes configured transfer details", async () => {
  const store = new MemoryStore();
  store.paymentSettings = PAYMENT_SETTINGS;
  const deps = makeDeps(store, { authenticate: async () => OWNER });

  const response = await handleDealerSignupReview(post("approve", { application_id: APP_ID }), deps);
  assert.equal(response.status, 200);
  assert.equal(deps.mails.length, 1);
  assert.ok(deps.mails[0].text.includes("19001234567890"));
  assert.ok(deps.mails[0].text.includes("1.000.000 đ"));
  assert.ok(deps.mails[0].text.includes("BMQ DLM-20261103-0001"));
  assert.ok(deps.mails[0].html.includes("img.vietqr.io"));
});
