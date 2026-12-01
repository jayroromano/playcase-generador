# PLAYCASE · integración con Shopify (Drive después del pago)

El cliente genera un PNG y el iframe lo envía por HTTPS a `/api/designs`. Con
`PLAYCASE_SAVE_AFTER_PAYMENT=true`, el backend conserva una copia privada temporal en Vercel Blob
(30 días) y devuelve el `requestId` para asociarlo a la línea del carrito. Shopify conserva la
propiedad `_playcase_design_id` en la línea del pedido. Al recibir `orders/paid`,
`/api/shopify-orders-paid` verifica la firma de Shopify, copia el PNG a Drive con el nombre
`Pedido 1001.png` y borra la copia temporal. Si un pedido contiene varios diseños, usa
`Pedido 1001 - 1.png`, `Pedido 1001 - 2.png`, etc. Los diseños sin compra caducan en Vercel y no
aparecen en Drive. Con la variable desactivada, se mantiene el flujo anterior de guardado directo
en Drive al confirmar el diseño.

## 1. URLs

| Uso | URL |
|---|---|
| Cliente (iframe de la tienda) | `https://TU-GENERADOR.vercel.app/?modo=cliente` |
| Administrador | `https://TU-GENERADOR.vercel.app/` |

`?modo=cliente` solo oculta controles avanzados en la interfaz. **La seguridad real está en el
servidor**: el panel de administración exige una sesión emitida por el servidor y las APIs aplican
autenticación, orígenes permitidos, límites y validación.

El panel de administración (`/`) muestra una pantalla de acceso hasta que el servidor valida la
cookie `playcase_admin` (HttpOnly, `SameSite=Strict`, `Path=/api`, 8 horas). Quitar `?modo=cliente`
de la URL **no** da acceso: sin sesión válida solo se ve el formulario de acceso.

Las herramientas exclusivas del administrador (subir imagen, tipografía, nombre de archivo y
descarga del PNG) se ejecutan en el navegador. La sesión protege el acceso normal al panel y las
APIs; como todo el HTML es estático, alguien que manipule el código de la página desde las
herramientas del navegador podría ejecutar funciones locales. No se considera un mecanismo
anticopia: los datos sensibles y la autenticación real viven en el servidor.

## 2. Variables de entorno

Configúralas en Vercel → Settings → Environment Variables. No inventes valores: usa los de tu
cuenta y tu tienda.

| Variable | Para qué |
|---|---|
| `PLAYCASE_PUBLIC_API` | `true` abre `search`, `resolve` e `img` al público (necesario para clientes). Si no es `true`, esas APIs exigen sesión de administrador o la cabecera heredada `x-key`. |
| `PLAYCASE_ALLOWED_ORIGINS` | Dominios autorizados, separados por comas y sin barra final. Debe incluir el dominio exacto de la tienda y, si se usa, el dominio propio. |
| `ADMIN_KEY` | Clave del panel de administración. Es obligatoria para entrar, incluso con `PLAYCASE_PUBLIC_API=true`. Si no se define, se usa `ACCESS_KEY`. |
| `ACCESS_KEY` | Clave interna heredada. También sirve como `ADMIN_KEY` si no defines `ADMIN_KEY`. |
| `PLAYCASE_SESSION_SECRET` | **Obligatorio en producción.** Secreto propio para firmar la cookie de sesión: mínimo 32 caracteres y distinto de `ADMIN_KEY`. Si falta, es corto o coincide con la clave, el panel admin queda deshabilitado (login `503`). En local es opcional: si no se define, se usa la clave. |
| `SPOTIFY_CLIENT_ID` | Opcional, solo servidor, para resolver enlaces de Spotify. |
| `SPOTIFY_CLIENT_SECRET` | Opcional, solo servidor. Nunca se envía al navegador. |
| `PLAYCASE_DRIVE_CLIENT_ID` | ID de cliente OAuth de Google, solo servidor. |
| `PLAYCASE_DRIVE_CLIENT_SECRET` | Secreto OAuth de Google, solo servidor. |
| `PLAYCASE_DRIVE_REFRESH_TOKEN` | Refresh token con permiso de escritura en Drive, solo servidor. |
| `PLAYCASE_DRIVE_DESIGNS_FOLDER_ID` | ID de la carpeta privada PLAYCASE — DISEÑOS. |
| `PLAYCASE_SAVE_AFTER_PAYMENT` | Pon `true` para staging privado y guardado en Drive solo tras el pago. |
| `SHOPIFY_WEBHOOK_SECRET` | Clave de firma que Shopify muestra en **Configuración → Notificaciones → Webhooks**. Solo servidor. |

Para staging hace falta crear un almacén **privado** de Vercel Blob y conectarlo al proyecto de
Vercel. Al conectarlo, selecciona que se añada `BLOB_READ_WRITE_TOKEN` como variable de entorno;
queda guardado como secreto en Vercel. No pegues ese token en el código ni en GitHub.

Ejemplo de formato (no son valores reales):

```
PLAYCASE_PUBLIC_API=true
PLAYCASE_ALLOWED_ORIGINS=https://mi-tienda.myshopify.com,https://www.mi-dominio.com
ADMIN_KEY=una-clave-larga-y-aleatoria
PLAYCASE_SESSION_SECRET=otro-secreto-largo-y-aleatorio
```

Sin `ADMIN_KEY` ni `ACCESS_KEY`, el panel de administración queda deshabilitado (el login responde
`503`) y no se abre por defecto. En producción, `PLAYCASE_SESSION_SECRET` también es obligatorio:
si falta, mide menos de 32 caracteres o coincide con la clave de administrador, **no se habilitan
sesiones administrativas** y el login responde `503`. En local, `http://localhost:4173` y
`http://127.0.0.1:4173` se permiten automáticamente. En producción solo se aceptan orígenes
`https://`.

## 3. Contrato de `postMessage`

El iframe nunca usa `'*'`. El destino se toma de `PLAYCASE_ALLOWED_ORIGINS` y cada mensaje
recibido se valida contra ese mismo origen.

### Padre (Shopify) → iframe

| Mensaje | Cuándo |
|---|---|
| `{ type: 'playcase:init' }` | Al cargar el iframe o al abrir el modal. |
| `{ type: 'playcase:ping' }` | Para comprobar que el iframe responde. |

### Iframe → padre

| Mensaje | Contenido |
|---|---|
| `playcase:ready` | `{ type, version: 1, mode: 'cliente' \| 'admin' }` |
| `playcase:pong` | `{ type, version: 1 }` |
| `playcase-design-confirmed` | Metadatos del diseño generado (ver abajo). |

Ejemplo real de confirmación:

```json
{
  "type": "playcase-design-confirmed",
  "version": 1,
  "status": "generated",
  "saved": true,
  "requestId": "pc_8f1c…",
  "designId": "ID_real_del_archivo_en_Drive",
  "song": "LA GRACIOSA",
  "artist": "Quevedo & Elvis Crespo",
  "minute": "0:42",
  "image": { "mimeType": "image/png", "size": 53162, "width": 920, "height": 1134 }
}
```

Reglas importantes:

- El iframe sube el PNG a `/api/designs`; el servidor valida el origen, el tipo, las dimensiones,
  el tamaño (máximo 4 MB) y limita las solicitudes por IP.
- Con `PLAYCASE_SAVE_AFTER_PAYMENT=true`, el PNG y sus datos de canción se guardan en Vercel Blob
  privado con caducidad automática a los 30 días. `designId` es entonces el `requestId`, que Shopify
  conserva en la línea del pedido; el archivo todavía no se sube a Drive.
- El webhook solo procesa el evento `orders/paid`, valida `X-Shopify-Hmac-SHA256` sobre el cuerpo
  original y usa el ID de pedido más el `requestId` para no crear duplicados ante reintentos.
- Tras copiar el PNG a la carpeta privada de Drive, borra la copia temporal. Un pedido pagado sin
  un diseño temporal coincidente genera un error para que Shopify vuelva a intentarlo y quede
  visible en las entregas fallidas.
- Con la variable desactivada, `designId` sigue siendo el ID de Drive y se guarda al confirmar.
- `requestId` identifica la solicitud de generación; no es el ID del pedido de Shopify.

## 4. Snippet para el tema (no aplicar todavía)

El iframe debe apuntar a la URL real del generador. Este ejemplo es solo una plantilla:
sustituye `https://TU-GENERADOR.vercel.app` y el `id` del iframe por los de tu tema.

```html
<iframe
  id="playcase-frame"
  src="https://TU-GENERADOR.vercel.app/?modo=cliente"
  title="Diseña tu funda"
  style="width:100%;height:760px;border:0"
></iframe>

<script>
  (function () {
    var PLAYCASE_ORIGIN = 'https://TU-GENERADOR.vercel.app';
    var frame = document.getElementById('playcase-frame');

    function send(type) {
      if (!frame || !frame.contentWindow) return;
      frame.contentWindow.postMessage({ type: type }, PLAYCASE_ORIGIN);
    }

    window.addEventListener('message', function (event) {
      if (event.origin !== PLAYCASE_ORIGIN) return;
      var data = event.data;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

      if (data.type === 'playcase:ready') {
        send('playcase:init');
      }

      if (data.type === 'playcase-design-confirmed' && data.saved === true && data.designId) {
        console.log('Diseño guardado en Drive', data.designId, data.image);
      }
    });

    frame.addEventListener('load', function () { send('playcase:init'); });
  })();
</script>
```

Si el tema usa una Content-Security-Policy estricta, añade el dominio del generador a `frame-src`.

## 5. Medidas de seguridad incluidas

- APIs solo por `GET` (y `OPTIONS` para CORS); el resto responde `405`.
- Validación de longitud y limpieza de `song`, `artist` y `url`.
- Rate limiting en memoria: búsqueda 30/min (90 con sesión o `x-key`), resolución 20/min
  (40 con sesión), imágenes 60/min (180 con sesión), configuración 60/min.
- Login de administrador: 8 intentos por IP cada 15 minutos; sesión 60/min y logout 30/min.
- Orígenes permitidos mediante variable de entorno; `Origin` desconocido → `403`. El propio
  dominio del panel se acepta como mismo origen para que el login funcione en Vercel.
- Panel de administración: cookie `playcase_admin` firmada con HMAC, `HttpOnly`,
  `SameSite=Strict`, `Path=/api`, `Secure` en producción y 8 horas de validez. La clave se envía
  solo en la cabecera `x-admin-key` del login y nunca se guarda en `localStorage`.
- En producción `PLAYCASE_SESSION_SECRET` es obligatorio (mínimo 32 caracteres y distinto de
  `ADMIN_KEY`). Si falta, es corto o coincide con la clave, no se habilitan sesiones admin.
- Sin `ADMIN_KEY`/`ACCESS_KEY`, el login admin responde `503`; no queda abierto.
- El logout borra la cookie en el navegador. La sesión es stateless: un token copiado seguiría
  siendo válido hasta caducar (8 horas). Para revocación inmediata haría falta un almacén compartido.
- Las APIs públicas siguen abiertas con `PLAYCASE_PUBLIC_API=true`; el panel admin no.
- Imágenes: solo `https`, hosts de carátulas permitidos, sin credenciales, puerto 443,
  sin seguir redirecciones, máximo 8 MB, tipo real verificado por magic bytes (JPEG/PNG/WebP).
- Errores públicos genéricos; el detalle queda solo en el log del servidor.
- `/api/config` solo devuelve `publicApi`, `requiresKey`, `adminAuth`, `allowedOrigins` y `version`.
- El PNG se envía como `image/png` a `/api/designs`; los secretos de Google nunca llegan al navegador.
- El tema solo habilita la compra tras recibir `saved: true` y el `designId` devuelto por Drive.
- Shopify guarda el `designId` como propiedad oculta de la línea del producto y lo conserva en el pedido.

### Limitaciones del rate limiting en Vercel

Los contadores viven en memoria de cada instancia. Vercel puede arrancar varias instancias y
reciclarlas en cualquier momento, así que el límite es **best-effort por instancia**: no es un
límite global fiable. Para un límite estricto y compartido haría falta un almacén externo
(Vercel KV/Upstash Redis) o un WAF. Mientras tanto, el login mantiene además una clave larga y
la cookie se firma con HMAC; el rate limit reduce fuerza bruta, pero no la elimina al 100 %.

## 6. Cómo probar en local

```powershell
cd playcase-generador
npm.cmd test
npm.cmd start
```

- Cliente: abre `http://localhost:4173/?modo=cliente`.
- Administrador: abre `http://localhost:4173/`, introduce la clave y comprueba que sin ella solo
  se ve la pantalla de acceso.
- Comunicación: abre `http://localhost:4173/parent-demo`, pulsa «Enviar playcase:init»,
  «Enviar playcase:ping» y, dentro del iframe, «Confirmar mi diseño». La página del padre debe
  mostrar `playcase:ready`, `playcase:pong` y `playcase-design-confirmed` con `saved: true` y `designId`.

## 7. Pendientes para fases siguientes

1. Configurar las variables de entorno de Drive en Vercel Preview y comprobar que los IDs de carpeta y OAuth son correctos.
2. Añadir el origen exacto del dominio Shopify (myshopify y el dominio personalizado cuando se compre) a `PLAYCASE_ALLOWED_ORIGINS`.
3. Actualizar `generator_url` en la copia privada del tema a la URL Vercel Preview de la rama que implemente el guardado.
4. Probar guardado real y una compra de prueba en entorno seguro; verificar que `_playcase_design_id` aparece en la línea del pedido y que el PNG existe en Drive.
5. Para activar el guardado tras pago: conectar un almacén Vercel Blob privado en Preview; añadir `PLAYCASE_SAVE_AFTER_PAYMENT=true`; crear un webhook **Order payment** en **Configuración → Notificaciones → Webhooks**, formato JSON y URL `https://TU-GENERADOR.vercel.app/api/shopify-orders-paid`; copiar la clave de firma que muestra Shopify a `SHOPIFY_WEBHOOK_SECRET`; guardar y redeplegar. Repetir la configuración para Production cuando se vaya a lanzar el generador de producción.
6. En Shopify, probar una compra de prueba pagada y comprobar que el PNG aparece como `Pedido <número>.png` en la carpeta configurada y que el diseño temporal desaparece. Una simple confirmación o añadir al carrito no crea el archivo final en Drive.
7. Printify y fabricación siguen pendientes de su propio flujo.
8. Valorar un almacén compartido (KV/Upstash) para que el rate limiting sea global.
