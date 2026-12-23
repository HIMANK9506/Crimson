import { DshCuaBridge } from '../cua/bridge';

async function main() {
  const bridge = new DshCuaBridge();
  try {
    console.log('Connecting to dsh_cua...');
    const res = await bridge.runCode('const apps = await cua.listApps(); inspect(apps.slice(0, 8));');
    console.log('CUA_SMOKE_RESULT:', res.text.slice(0, 600));
  } finally {
    await bridge.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
