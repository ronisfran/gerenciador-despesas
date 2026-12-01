import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

function initFirebaseAdmin() {
  if (getApps().length > 0) return getFirestore();

  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!rawServiceAccount) {
    throw new Error("Variável FIREBASE_SERVICE_ACCOUNT_JSON não configurada.");
  }

  const serviceAccount = JSON.parse(rawServiceAccount);
  initializeApp({
    credential: cert(serviceAccount),
    projectId: serviceAccount.project_id || "gerenciador-despesas-3f619",
  });

  return getFirestore();
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Método não permitido. Use POST." });
  }

  // Validação opcional de token do webhook (ex.: Asaas)
  const expectedToken = process.env.WEBHOOK_ACCESS_TOKEN;
  if (expectedToken) {
    const receivedToken = req.headers["asaas-access-token"];
    if (receivedToken !== expectedToken) {
      return res.status(401).json({ error: "Token de webhook inválido." });
    }
  }

  try {
    const payload = req.body || {};
    const event = payload.event || "unknown";
    const payment = payload.payment || {};

    console.log("Webhook recebido no Finanzzas:", {
      event,
      paymentId: payment.id || null,
      status: payment.status || null,
    });

    // Se houver uma regra de atualização no Firestore, inicializa o Admin SDK
    // Exemplo: atualizar documento do usuário se você enviar uid em externalReference
    if (payment.externalReference && process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const db = initFirebaseAdmin();
      const userId = String(payment.externalReference).trim();

      if (userId) {
        const isConfirmed =
          event === "PAYMENT_RECEIVED" ||
          event === "PAYMENT_CONFIRMED" ||
          payment.status === "RECEIVED" ||
          payment.status === "CONFIRMED";

        await db
          .collection("users")
          .doc(userId)
          .set(
            {
              lastWebhookEvent: event,
              lastPaymentId: payment.id || null,
              lastPaymentStatus: payment.status || null,
              ...(isConfirmed ? { plan: "pro" } : {}),
              webhookUpdatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
      }
    }

    return res.status(200).json({ ok: true, event });
  } catch (error) {
    console.error("Erro ao processar webhook:", error);
    return res.status(500).json({ error: "Erro interno ao processar webhook." });
  }
}