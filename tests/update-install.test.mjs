/**
 * Pruebas del reemplazo del ejecutable portable. Puras: no abren Electron ni
 * tocan archivos, solo verifican qué ruta se reemplaza y qué hace el script.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isPortableBuild, portableExecutable, replaceScript } from '../electron/update-install.cjs';

test('en el portable se reemplaza el .exe real, no el descomprimido en temp', () => {
  const env = { PORTABLE_EXECUTABLE_FILE: 'C:\\Users\\Sami\\Descargas\\ATELIER-1.3.0-portable.exe' };
  assert.equal(
    portableExecutable(env, 'C:\\Users\\Sami\\AppData\\Local\\Temp\\abc\\ATELIER.exe'),
    'C:\\Users\\Sami\\Descargas\\ATELIER-1.3.0-portable.exe',
  );
  // Instalado (NSIS) o en desarrollo no hay variable: manda process.execPath.
  assert.equal(portableExecutable({}, 'C:\\Program Files\\ATELIER\\ATELIER.exe'), 'C:\\Program Files\\ATELIER\\ATELIER.exe');
  assert.equal(portableExecutable(null, 'C:\\x\\ATELIER.exe'), 'C:\\x\\ATELIER.exe');
});

test('el script mueve el archivo sobre la ruta actual y vuelve a abrir la app', () => {
  const script = replaceScript({
    source: 'C:\\Users\\Sami\\Descargas\\ATELIER-1.4.0.exe',
    target: 'C:\\Users\\Sami\\Descargas\\ATELIER-1.3.0-portable.exe',
  });
  assert.match(script, /set "SRC=C:\\Users\\Sami\\Descargas\\ATELIER-1\.4\.0\.exe"/);
  assert.match(script, /set "DST=C:\\Users\\Sami\\Descargas\\ATELIER-1\.3\.0-portable\.exe"/);
  assert.match(script, /move \/y "%SRC%" "%DST%"/);
  // Solo el build portable se reemplaza en el lugar: el instalador se abre.
  assert.equal(isPortableBuild('C:\\Descargas\\ATELIER-1.4.0-portable.exe'), true);
  assert.equal(isPortableBuild('C:\\Descargas\\ATELIER-1.4.0-setup.exe'), false);
  assert.equal(isPortableBuild(''), false);
  // `timeout` no sirve con la entrada redirigida: la espera va con ping.
  assert.match(script, /ping -n 2 127\.0\.0\.1/);
  assert.doesNotMatch(script, /timeout \/t/);
  assert.match(script, /start "" "%DST%"/);
  assert.match(script, /del "%~f0"/);
  // Con espacios en la ruta tiene que seguir funcionando (todo va entre comillas).
  assert.ok(script.includes('set "DST=C:\\Users\\Sami\\Descargas\\ATELIER-1.3.0-portable.exe"'));
});

test('si no hay rutas no se arma un script a medias', () => {
  assert.equal(replaceScript({ source: '', target: 'C:\\x.exe' }), '');
  assert.equal(replaceScript({ source: 'C:\\y.exe', target: '' }), '');
  assert.equal(replaceScript({}), '');
});
