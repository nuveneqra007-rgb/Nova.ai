import 'dotenv/config';
import { applySchemaToClient, createLibsqlClient, isTursoConfigured } from '../src/db.ts';

async function main(): Promise<void> {
  if (!isTursoConfigured()) {
    console.error('Error: TURSO_DATABASE_URL no está configurada en el entorno (.env).');
    console.error('Configura TURSO_DATABASE_URL y TURSO_AUTH_TOKEN antes de inicializar Turso remoto.');
    process.exitCode = 1;
    return;
  }

  const client = createLibsqlClient();
  try {
    console.log('[Turso Init] Aplicando esquema e índices en Turso...');
    await applySchemaToClient(client);
    const migrations = await client.execute('SELECT version, name, applied_at FROM _migrations ORDER BY version ASC');
    console.log('[Turso Init] Tablas e índices inicializados correctamente.');
    console.log('[Turso Init] Migraciones activas:', migrations.rows);
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error('[Turso Init] Error al inicializar la base de datos:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
