import { env } from './config/env.js';
import { buildApp } from './app.js';
async function main() {
    const app = await buildApp();
    await app.listen({ port: env.PORT, host: env.HOST });
}
main().catch((err) => {
    console.error(err);
    process.exit(1);
});
//# sourceMappingURL=server.js.map