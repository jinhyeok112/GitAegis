import "server-only";
import { randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2";
import { getDatabase } from "@/lib/server/db";
import { encryptGitHubToken, decryptGitHubToken } from "@/lib/server/token-encryption";
import { ServiceError } from "@/lib/server/errors";

export const GITHUB_RECONNECT_MESSAGE = "GitHub가 저장소 접근 인증을 거절했습니다. GitHub 권한을 다시 연결해 주세요.";
export const GITHUB_AUTHORIZATION_CHECK_MINUTES = 15;

export async function saveGitHubAccount(profile: { id: string; login: string; email: string | null }, accessToken: string, scope: string) {
  const encryptedToken = encryptGitHubToken(accessToken);
  const connection = await getDatabase().getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute("INSERT INTO users (id, github_user_id, github_login, email) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE github_login = VALUES(github_login), email = VALUES(email)", [randomUUID(), profile.id, profile.login, profile.email]);
    const [users] = await connection.execute<RowDataPacket[]>("SELECT id FROM users WHERE github_user_id = ?", [profile.id]);
    const userId = String(users[0].id);
    await connection.execute(`INSERT INTO github_accounts (user_id, encrypted_access_token, scope, next_authorization_check_at)
      VALUES (?, ?, ?, TIMESTAMPADD(MINUTE, ?, UTC_TIMESTAMP(3)))
      ON DUPLICATE KEY UPDATE encrypted_access_token = VALUES(encrypted_access_token), scope = VALUES(scope),
        reconnect_required_at = NULL, next_authorization_check_at = VALUES(next_authorization_check_at), updated_at = UTC_TIMESTAMP(3)`,
      [userId, encryptedToken, scope, GITHUB_AUTHORIZATION_CHECK_MINUTES]);
    await connection.execute(`UPDATE repository_commit_checks c JOIN repositories r ON r.id = c.repository_id
      SET c.error_message = NULL, c.next_check_at = UTC_TIMESTAMP(3)
      WHERE r.user_id = ? AND c.error_message = ?`, [userId, GITHUB_RECONNECT_MESSAGE]);
    await connection.commit();
    return userId;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function getGitHubAccount(userId: string) {
  const [rows] = await getDatabase().execute<RowDataPacket[]>("SELECT encrypted_access_token, scope, reconnect_required_at FROM github_accounts WHERE user_id = ?", [userId]);
  const account = rows[0];
  if (!account || account.reconnect_required_at) throw new ServiceError("GITHUB_RECONNECT_REQUIRED", GITHUB_RECONNECT_MESSAGE, 409);
  const encryptedToken = String(account.encrypted_access_token);
  try {
    return { userId, encryptedToken, accessToken: decryptGitHubToken(encryptedToken), scope: String(account.scope) };
  } catch (error) {
    if (error instanceof ServiceError && error.code === "GITHUB_RECONNECT_REQUIRED") await flagGitHubReconnect(userId, encryptedToken);
    throw error;
  }
}

export async function flagGitHubReconnect(userId: string, encryptedToken: string) {
  // An in-flight request using an old credential may finish after reauthorization.
  await getDatabase().execute(`UPDATE github_accounts SET reconnect_required_at = UTC_TIMESTAMP(3), updated_at = updated_at
    WHERE user_id = ? AND BINARY encrypted_access_token = ? AND reconnect_required_at IS NULL`, [userId, encryptedToken]);
}
