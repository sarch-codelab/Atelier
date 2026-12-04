'use strict';

/**
 * Ruta del ejecutable que el operador abrió.
 *
 * En el build portable, `process.execPath` apunta al ejecutable descomprimido
 * en la carpeta temporal: reemplazar ese archivo no actualiza nada. El launcher
 * portable publica la ruta real en `PORTABLE_EXECUTABLE_FILE`.
 */
function portableExecutable(env, execPath) {
  const fromEnv = String((env && env.PORTABLE_EXECUTABLE_FILE) || '').trim();
  return fromEnv || String(execPath || '');
}

/**
 * Script que reemplaza el ejecutable actual cuando la app ya se cerró.
 *
 * El archivo en uso está bloqueado, así que el `.cmd` espera a que el proceso
 * termine, mueve el instalador descargado sobre la ruta actual (una sola copia,
 * mismo nombre y carpeta) y vuelve a abrir la app. Si no puede escribir en esa
 * carpeta, abre el archivo descargado para que la actualización no se pierda.
 */
function replaceScript({ source, target }) {
  const src = String(source || '').trim();
  const dst = String(target || '').trim();
  if (!src || !dst) return '';
  return [
    '@echo off',
    'setlocal',
    `set "SRC=${src}"`,
    `set "DST=${dst}"`,
    'rem El ejecutable sigue en uso: se reintenta hasta 40 segundos.',
    'rem Se usa ping y no timeout: timeout falla con la entrada redirigida.',
    'for /L %%i in (1,1,40) do (',
    '  move /y "%SRC%" "%DST%" >nul 2>&1 && goto launch',
    '  ping -n 2 127.0.0.1 >nul',
    ')',
    'rem No se pudo reemplazar (carpeta sin permiso): se abre el descargado.',
    'start "" "%SRC%"',
    'goto end',
    ':launch',
    'start "" "%DST%"',
    ':end',
    'del "%~f0" >nul 2>&1',
    'endlocal',
    '',
  ].join('\r\n');
}

/**
 * El archivo publicado es el build portable: es el único que se reemplaza en
 * el lugar. Si el feed ofrece el instalador, se abre en vez de renombrarlo.
 */
function isPortableBuild(fileName) {
  return /-portable\.exe$/i.test(String(fileName || '').trim());
}

module.exports = { portableExecutable, replaceScript, isPortableBuild };
