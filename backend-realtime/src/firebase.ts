import { existsSync } from "node:fs";
import { applicationDefault, cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

export function assertFirebaseCredentials(env: NodeJS.ProcessEnv = process.env): void {
  const { FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY, GOOGLE_APPLICATION_CREDENTIALS } = env;
  if (FIREBASE_PROJECT_ID && FIREBASE_CLIENT_EMAIL && FIREBASE_PRIVATE_KEY) return;
  if (GOOGLE_APPLICATION_CREDENTIALS && existsSync(GOOGLE_APPLICATION_CREDENTIALS)) return;
  throw new Error(
    "Faltan credenciales de Firebase: define FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL y FIREBASE_PRIVATE_KEY, " +
    "o GOOGLE_APPLICATION_CREDENTIALS con la ruta a un archivo de cuenta de servicio que exista."
  );
}

/** El app por defecto también lo usan los repositorios existentes de BE-01. */
export function initializeFirebase(): void {
  if (getApps().some(app => app.name === "[DEFAULT]")) return;
  assertFirebaseCredentials();
  const { FIREBASE_PROJECT_ID: projectId, FIREBASE_CLIENT_EMAIL: clientEmail, FIREBASE_PRIVATE_KEY: rawKey } = process.env;
  if (projectId && clientEmail && rawKey) {
    initializeApp({
      credential: cert({
        projectId,
        clientEmail,
        privateKey: rawKey.replace(/^["']|["']$/g, "").replace(/\\r/g, "").replace(/\r/g, "").replace(/\\n/g, "\n"),
      }),
    });
  } else {
    initializeApp({ credential: applicationDefault(), ...(projectId ? { projectId } : {}) });
  }
}

export interface PerfilVisual {
  uid: string;
  username: string;
  iniciales: string;
  avatar?: string;
}

export async function obtenerPerfilesVisuales(uids: string[]): Promise<Map<string, PerfilVisual>> {
  const resultado = new Map<string, PerfilVisual>();
  const unicos = [...new Set(uids.filter(Boolean))];
  if (unicos.length === 0) return resultado;

  initializeFirebase();
  const db = getFirestore();
  const refs = unicos.map((uid) => db.collection("users").doc(uid));
  const docs = await db.getAll(...refs);

  for (const doc of docs) {
    if (!doc.exists) continue;
    const d = doc.data() ?? {};
    const nombres = typeof d.nombres === "string" ? d.nombres.trim() : "";
    const apellidos = typeof d.apellidos === "string" ? d.apellidos.trim() : "";
    const username = typeof d.username === "string" ? d.username.trim() : "usuario";
    const iniciales =
      `${nombres.charAt(0)}${apellidos.charAt(0)}`.toUpperCase() ||
      username.slice(0, 2).toUpperCase() ||
      "US";

    resultado.set(doc.id, {
      uid: doc.id,
      username,
      iniciales,
      ...(typeof d.avatar === "string" && d.avatar ? { avatar: d.avatar } : {}),
    });
  }

  return resultado;
}