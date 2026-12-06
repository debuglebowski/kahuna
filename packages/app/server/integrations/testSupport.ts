import { pool } from "../db"
import type { AnyConnector, AnySyncObject } from "./connector"
import { type Binding, ensureBinding } from "./sync"

/**
 * Test support: an object's binding, switched on the way a member would after
 * setting it up — new bindings start off and import nothing.
 */
export const enabledBinding = async (
  connector: AnyConnector,
  conn: unknown,
  object: AnySyncObject,
): Promise<Binding> => {
  const off = await ensureBinding(connector, conn, object)
  await pool.query(`UPDATE integration_binding SET enabled = true WHERE id = $1`, [off.id])
  return ensureBinding(connector, conn, object)
}
