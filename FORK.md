# career-ops — fork endurecido y optimizado

Fork de [career-ops-hq/career-ops](https://github.com/career-ops-hq/career-ops) v1.41.0 (MIT) con dos objetivos: cerrar los riesgos de seguridad encontrados en una auditoría y gastar menos tokens de IA para llegar antes a las ofertas que valen la pena.

La auditoría no encontró malware, prompts ocultos, inyecciones ni telemetría en el original. Los cambios corrigen **riesgos de diseño**, no código malicioso.

## Cambios de seguridad

| Riesgo en el original | Qué hace este fork |
|---|---|
| `batch/batch-runner.sh` y `batch-tailor.mjs` lanzaban Claude con `--dangerously-skip-permissions` sobre ofertas de empleo bajadas de internet. Una inyección de prompt en una oferta podía ejecutar cualquier comando en tu equipo. | `lib/worker-tool-scope.mjs` genera una lista permitida: leer, escribir informes, WebFetch/WebSearch y **solo** `node <script>.mjs` del propio proyecto. Sin shell libre (`curl`, `rm`, `node -e`), sin subagentes, sin MCP. Prohíbe escribir código, `package.json`, `.env`, `portals.yml`, `config/`, `.git/` y `.claude/`, así que un worker no puede reescribir un script y luego ejecutarlo. Scripts que instalan software o lanzan otros agentes quedan fuera. Si el módulo falta, el worker corre **sin ninguna shell**. |
| Grok se lanzaba con `--always-approve`. | Bloqueado salvo que pongas `CAREER_OPS_UNSAFE_SKIP_PERMISSIONS=1`. |
| El agente comprobaba actualizaciones "en silencio" en cada sesión y el actualizador descargaba y re-ejecutaba código del repo original. | La comprobación es opcional (`updates.check: auto` en `config/profile.yml`). El origen de las actualizaciones es este fork (`CAREER_OPS_UPDATE_REPO`, por defecto `jpdr1443/career-ops`), así una versión del original no puede borrar estos parches sin que la revises. |
| Dependencias con rangos `^` y sin lockfile. | Versiones exactas en `package.json`. |

**Vía de escape:** `CAREER_OPS_UNSAFE_SKIP_PERMISSIONS=1` restaura el comportamiento original con un aviso. Úsala solo dentro de un contenedor desechable.

### Cómo traer cambios del original

1. En GitHub, en este fork: **Sync fork** (o `git fetch upstream && git merge upstream/main`).
2. Revisa el diff, sobre todo `batch/`, `update-system.mjs`, `hooks/`, `AGENTS.md` y `package.json`.
3. Corre `npm run lint && node test-all.mjs --quick`.
4. Publica un release en el fork. Solo entonces `/career-ops update` lo ofrece.

## Búsqueda más eficiente

El paso caro de career-ops es la evaluación completa A-H: cada oferta carga unos 80 KB de instrucciones más la JD. El original ya tenía tres filtros gratuitos, pero sueltos, así que en la práctica el agente evaluaba el inbox de arriba abajo.

**`node shortlist.mjs`** (o `npm run shortlist`) los encadena sin gastar tokens:

1. Ordena todas las ofertas pendientes de `data/pipeline.md` por encaje de título, lugar y salario con tu perfil.
2. Descarga en paralelo la JD de las mejores 40 desde la API pública de cada portal (Greenhouse, Lever, Ashby, Workday…), con un máximo de 2 peticiones a la vez por portal, y detecta las que ya cerraron.
3. Puntúa cada JD contra tu `cv.md` y tu perfil (`prescore`).
4. Entrega `data/shortlist.md`: las 10 que vale la pena evaluar con IA, las probablemente descartables (con el motivo), las cerradas y las que no se pudieron puntuar.

No edita el inbox, no registra descartes ni llama a ningún modelo: recomienda y tú decides. Opciones: `--top`, `--fetch`, `--concurrency`, `--no-fetch` (sin red), `--json`, `--no-write`.

### Skill `job-search-fast`

`.agents/skills/job-search-fast/SKILL.md` sirve a cualquier persona y no depende de un perfil concreto. Dirige el flujo barato:

```
/job-search-fast setup     # perfil mínimo: roles, lugar, salario, CV, empresas
/job-search-fast           # rutina diaria: scan --since 7 → shortlist → evaluar solo el top que elijas
/job-search-fast evaluate 5
/job-search-fast weekly    # + tracker, seguimientos y patrones de rechazo
```

## Archivos nuevos o cambiados

- Nuevos: `lib/worker-tool-scope.mjs`, `shortlist.mjs`, `.agents/skills/job-search-fast/SKILL.md`, `tests/worker-tool-scope.test.mjs`, `tests/shortlist.test.mjs`, `FORK.md`.
- Cambiados: `batch/batch-runner.sh`, `batch-tailor.mjs`, `update-system.mjs`, `AGENTS.md` (Update Check), `package.json`, `config/profile.example.yml`, `lib/update-manifest.mjs`, `tests/headless-permission-flags.test.mjs`.

## Qué más se le podría mejorar (pendiente)

- **Lockfile reproducible.** Versionar `package-lock.json` e instalar con `npm ci` en el hook de sesión, para fijar también las dependencias transitivas.
- **Contenedor para el batch.** Un `docker run` con el repo en solo lectura y red limitada a los portales haría el modo batch seguro incluso con la vía de escape activada.
- **Permisos de `.env`.** Que `doctor.mjs` avise si `.env` es legible por otros usuarios (`chmod 600`).
- **Releases firmados.** Verificar la firma del tag (`git verify-tag`) antes de que `update-system.mjs` aplique un release.
- **Ranking que aprende.** Usar los resultados de `/career-ops patterns` y `calibrate` para ajustar los pesos de `shortlist.mjs` (hoy 70 % JD y 30 % título/lugar/salario).
- **Alertas.** Programar `scan → shortlist` a diario y avisar solo cuando aparezca una oferta con puntaje 4.0 o más.
- **Descarga de JD para portales LATAM.** Get on Board, Computrabajo, Torre y OCC ya se escanean, pero `shortlist.mjs` solo puede bajar la JD sin tokens de los portales con API de texto (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable…). Añadir esos portales a `JD_TEXT_API_ATS` subiría la cobertura del pre-score en LATAM.
