# SoundCraft Web — despliegue oficial independiente

- **Aplicación:** <https://soundcraft-web-pwa.vercel.app>
- **Repositorio de despliegue:** <https://github.com/danielmaki123/soundcraft-web>
- **Repositorio oficial:** <https://github.com/storytold/soundcraft>
- **Base oficial:** `storytold/soundcraft` `main`, commit `3046052b4abd15b4ab1154801af59efcb8b9af48` (2026-12-26).
- **Licencia:** `MIT OR Apache-2.0`, con `LICENSE-APACHE`, `LICENSE-MIT`, `NOTICE` y `ATTRIBUTION.md` del upstream.

## Alcance

Este repositorio es un **fork de despliegue**, no una variante de SoundCraft. La aplicación que se publica es el `apps/soundcraft-web` oficial, sin cambios en `apps/`, `crates/`, el motor de audio ni la interfaz.

![SoundCraft Web oficial en producción](docs/images/standalone-web-official.png)

Los únicos archivos añadidos al upstream son:

| Archivo | Para qué sirve |
|---|---|
| `.github/workflows/web-pwa.yml` | Compila el WebAssembly oficial con Trunk, ejecuta la prueba web del upstream y despliega el artefacto en Vercel. |
| `deploy/vercel.json` | Cabeceras estáticas de Vercel: MIME de WASM, caché de assets con hash y `no-cache` para el HTML. |
| `STANDALONE_WEB.md` | Este documento. |

El workflow no parchea el proyecto: ejecuta `trunk build --release` en `apps/soundcraft-web` tal como está en el upstream y copia `deploy/vercel.json` junto con un `version.json` de identificación del despliegue. No hay service worker, autosave propio, Supabase ni cambios de interfaz o del motor.

## Verificación

- **CI/CD (run `52008150421`, commit de despliegue `6b3f90c`):** build, prueba oficial y deploy correctos. La prueba del upstream `node apps/soundcraft-web/tests/page-api.mjs dist/web` pasó en Chromium/Playwright contra el mismo artefacto estático que después se desplegó.
- **Origen del código:** el workflow solo se dispara para cambios en `apps/`, `crates/`, assets, Cargo o el propio workflow; `main` se mantiene como upstream más los tres archivos de despliegue.
- **Producción:** el despliegue de Vercel se considera válido solo si la URL permanente devuelve `version.json` con el mismo commit de GitHub que pasó las pruebas.
- **Comprobación de producción (6/6):** carga la demo oficial (9 pistas, 5 fuentes cargadas), cero service workers, sin manifest ni script de PWA personalizado; la reproducción WebAudio avanza el transporte; mezclador, mover/deshacer y edición de notas MIDI funcionan; al recargar sin guardar vuelve a la demo oficial (no hay autosave añadido); `Save Session` descarga un `.scraftz` válido; sin errores de página.

Producción sirve el commit `6b3f90c`; su árbol de aplicación coincide con el upstream `3046052` (`git diff upstream/main HEAD -- apps crates` vacío). Para repetir la comprobación:

```sh
curl -fsSL https://soundcraft-web-pwa.vercel.app/version.json
```

## Funcionalidades y limitaciones propias de SoundCraft Web

La versión web es la shell oficial del upstream. Estas son sus capacidades y límites reales, no carencias introducidas por este fork.

| Área | Comportamiento real |
|---|---|
| Reproducción | Funciona con WebAudio. El primer gesto del usuario puede ser necesario para reanudar el `AudioContext`. |
| Edición multipista | Funciona con la misma UI egui del escritorio: edición, undo, copiar/pegar, pistas, etc. |
| MIDI secuenciado | Funciona: piano roll, notas, importación y exportación de Standard MIDI File. |
| Mezclador y efectos integrados | Funcionan. Los plugins nativos externos no. |
| Importar/exportar | Audio y MIDI se importan con el selector de archivos del navegador. Los archivos se exportan como descargas. |
| Guardar/abrir proyecto | `Session > Save` descarga un único `.scraftz` con la sesión y su audio. `Open` permite abrir un `.scraftz` o `.scraft`; **no hay autosave ni recuperación automática al cerrar el navegador**. El respaldo es el archivo descargado. |
| PWA / offline | No incluido en la shell web oficial: no hay manifest, service worker ni caché offline. Esta build limpia no añade PWA. |
| Grabar audio | **No implementado en la web.** El botón de grabación sigue visible en la interfaz oficial; en una prueba exploratoria, armar una pista y pulsar Record provocó un panic WASM (`no filesystem on this platform`). No usar Record en la versión web. |
| MIDI de hardware en vivo | No disponible: la shell web no expone entradas MIDI de hardware (`midi_inputs` vacío). |
| Plugins nativos | CLAP, VST3 y Audio Units no se cargan en WASM; los efectos integrados sí. |
| Interfaces de audio / rutas | No se puede elegir dispositivo, buffer, ASIO/CoreAudio, acceder a archivos locales ni hacer streaming de disco. |
| Persistencia entre dispositivos | No existe. El proyecto solo vive en la pestaña/browser hasta que se descarga el `.scraftz`; no hay Supabase ni sincronización. |
| Móvil / tableta | La UI es de escritorio y densa. En una emulación de iPhone 15 con Chromium, la interfaz se vio ampliada y recortada; el motor respondía a los comandos, pero la UI táctil no es usable. El upstream no tiene un diseño responsive para este fin. |
| Safari/iOS | **No verificado.** La compatibilidad depende de WebGL2, WebAudio, WASM y las APIs de archivos del navegador. Playwright WebKit en Windows no expone WebAudio y los intentos con `safaridriver` en runners macOS alojados no obtuvieron sesión de Safari. No hay prueba en iPhone/iPad físico. |
| Rendimiento | La build ronda los 50 MB de WASM sin comprimir. El arranque en Chromium headless con SwiftShader midió varios segundos y el heap JS puede subir al guardar un proyecto; las cifras concretas dependen de máquina, GPU, red y tamaño de la sesión. No hay medición en hardware móvil real. |

No se ha cambiado nada de lo anterior: son limitaciones de SoundCraft Web en el upstream oficial.

## Actualizaciones desde el repositorio original

El remoto `upstream` apunta a `storytold/soundcraft`. El fork solo añade archivos nuevos, así que actualizar es un merge normal:

```sh
git fetch upstream main
git switch main
git merge --no-edit upstream/main
git push origin main
```

El push a `main` vuelve a compilar, ejecutar la prueba oficial y desplegar en Vercel. Si el upstream añadiera por su cuenta un archivo con el mismo nombre que los de despliegue, el conflicto se limitaría a `.github/workflows/web-pwa.yml`, `deploy/vercel.json` o este documento. También se puede usar **Sync fork** en GitHub y después publicar el commit resultante.

Para comprobar que la app sigue siendo exactamente la oficial:

```sh
git diff --stat upstream/main HEAD -- apps crates
# debe ser una salida vacía
git diff --name-only upstream/main HEAD
# debe listar solo los archivos de despliegue y esta documentación
```

## Operación del despliegue

- Proyecto Vercel: `soundcraft-web-pwa` (team `daniel-makis-projects`), dominio permanente <https://soundcraft-web-pwa.vercel.app>.
- Secretos de GitHub Actions: `VERCEL_TOKEN` (token clásico con alcance del team, caduca el 2027-12-26), `VERCEL_ORG_ID` y `VERCEL_PROJECT_ID`.
- El token debe tener alcance de team (`All Projects`): uno limitado solo al proyecto provoca un 403 cuando Vercel CLI intenta resolver el equipo.
- Los workflows originales del fork (CI de escritorio, releases, etc.) están deshabilitados; solo queda activo el de despliegue web.

### Recrear desde cero

1. Crear un fork de `storytold/soundcraft`.
2. Añadir los archivos de `.github/workflows/web-pwa.yml`, `deploy/vercel.json` y este documento.
3. Crear en Vercel un proyecto vacío `soundcraft-web-pwa` con framework “Other”.
4. Crear un token clásico con alcance del team y guardarlo, junto con los IDs de team y proyecto, como `VERCEL_TOKEN`, `VERCEL_ORG_ID` y `VERCEL_PROJECT_ID` en GitHub Actions.
5. Hacer push a `main`. El workflow construye, prueba y publica; no requiere servidor local, Xcode ni Mac.
