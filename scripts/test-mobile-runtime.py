"""Verify song MV in each mobile worktree's native QuickJS using synthetic responses."""
import argparse
import ctypes
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import urllib.parse
import zipfile

parser = argparse.ArgumentParser()
parser.add_argument('--ios', required=True, type=Path)
parser.add_argument('--android', required=True, type=Path)
args = parser.parse_args()
plugin = Path(__file__).resolve().parents[1]


def verify(platform, host, temporary):
    native = host / 'ios/Sources/MBJavaScript'
    library = temporary / (platform + '.dylib')
    subprocess.run(['clang', '-shared', '-fPIC', '-O2', '-DCONFIG_VERSION="2026-06-04"',
                    '-I' + str(native / 'include'), str(native / 'MBJavaScript.c'),
                    *[str(native / 'vendor' / name) for name in
                      ['quickjs.c', 'dtoa.c', 'libregexp.c', 'libunicode.c', 'cutils.c']],
                    '-o', str(library)], check=True, capture_output=True)
    lib = ctypes.CDLL(str(library))
    libc = ctypes.CDLL(None)
    libc.strdup.argtypes = [ctypes.c_char_p]
    libc.strdup.restype = ctypes.c_void_p
    callback_type = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p)
    saved = {}

    def host_call(_opaque, operation, arguments):
        try:
            op, a = operation.decode(), json.loads(arguments)
            if op == 'storage.get': value = saved.get(a[0])
            elif op == 'storage.set': saved[a[0]] = a[1]; value = None
            elif op == 'storage.remove': saved.pop(a[0], None); value = None
            elif op == 'md5': value = hashlib.md5(a[0].encode()).hexdigest()
            elif op == 'aes':
                value = subprocess.check_output(['openssl', 'enc', '-aes-128-ecb', '-K', a[0].encode().hex()], input=a[1].encode()).hex()
            elif op == 'url':
                u = urllib.parse.urlsplit(urllib.parse.urljoin(a[1], a[0]) if len(a) > 1 else a[0])
                value = {'href': u.geturl(), 'protocol': u.scheme + ':', 'host': u.netloc,
                         'hostname': u.hostname or '', 'pathname': u.path or '/',
                         'search': '?' + u.query if u.query else '', 'hash': '#' + u.fragment if u.fragment else ''}
            elif op == 'language': value = 'zh-CN'
            elif op == 't': value = a[0]
            else: raise ValueError('Unexpected host operation ' + op)
            result = {'value': value}
        except Exception as error:
            result = {'error': str(error)}
        return libc.strdup(json.dumps(result, ensure_ascii=False).encode())

    callback = callback_type(host_call)
    lib.mbjs_create.argtypes = [callback_type, ctypes.c_void_p, ctypes.c_size_t]
    lib.mbjs_create.restype = ctypes.c_void_p
    lib.mbjs_evaluate.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_int]
    lib.mbjs_start.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
    lib.mbjs_settle.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
    for name in ['mbjs_take_event', 'mbjs_result', 'mbjs_error_code']:
        getattr(lib, name).argtypes = [ctypes.c_void_p]
        getattr(lib, name).restype = ctypes.c_void_p
    lib.mbjs_free_string.argtypes = [ctypes.c_void_p]
    lib.mbjs_destroy.argtypes = [ctypes.c_void_p]
    pointer = lib.mbjs_create(callback, None, 256 << 20)
    requests = []
    has_mv = True

    def text(name):
        value = getattr(lib, name)(pointer)
        if not value: return None
        result = ctypes.string_at(value).decode()
        lib.mbjs_free_string(value)
        return result

    def finish(status):
        for _ in range(100):
            if status < 0: raise RuntimeError((text('mbjs_error_code'), text('mbjs_result')))
            if status == 1: return json.loads(text('mbjs_result'))
            event = json.loads(text('mbjs_take_event'))
            # Timeout events stay pending while the synthetic HTTP response completes.
            if event['kind'] in ['timer', 'cancel']: continue
            assert event['kind'] == 'fetch', event['kind']
            url = urllib.parse.urlsplit(event['url'])
            requests.append(url.path)
            if url.path == '/eapi/v3/song/detail':
                body = {'code': 200, 'songs': [{'id': 7, 'mv': 5 if has_mv else 0}]}
            elif url.path == '/api/song/enhance/play/mv/url':
                assert urllib.parse.parse_qs(url.query)['id'] == ['5']
                body = {'code': 200, 'data': {'id': 5, 'code': 200, 'url': 'https://fixture.vod.126.net/movie.mp4?key=%2F'}}
            elif url.path == '/eapi/song/enhance/player/url/v1':
                body = {'code': 200, 'data': [{'id': 7, 'code': 200, 'type': 'mp3', 'url': 'https://m1.music.126.net/song.mp3'}]}
            else: raise AssertionError(url.path)
            answer = {'status': 200, 'url': event['url'], 'headers': {}, 'setCookies': [], 'body': json.dumps(body)}
            status = lib.mbjs_settle(pointer, event['id'], 1, json.dumps(answer).encode(), 100)
        raise AssertionError('Too many runtime events')

    def call(name, values):
        return finish(lib.mbjs_start(pointer, name.encode(), json.dumps(values).encode(), 100))

    try:
        bootstrap = (host / 'ios/Sources/MBFoundation/Resources/PluginBootstrap.js').read_text()
        if platform == 'android':
            bootstrap = bootstrap.replace('platform: "ios", arch: "arm64"', 'platform: "android", arch: "arm64"')
        finish(lib.mbjs_evaluate(pointer, bootstrap.encode(), b'host.js', 0, 100))
        with zipfile.ZipFile(plugin / 'dist/plugin-universal.zip') as archive:
            source = archive.read('index.js')
        finish(lib.mbjs_evaluate(pointer, source, b'plugin.js', 1, 500))
        audio = call('stream', {'id': '7'})
        movie = call('video', {'id': '7', 'quality': 'auto'})
        assert movie['url'] == 'https://fixture.vod.126.net/movie.mp4?key=%2F'
        assert call('stream', {'id': '7'}) == audio and audio['type'] == 'mp3'
        has_mv = False
        count = len(requests)
        try: call('video', {'id': '7'}); raise AssertionError('Missing MV succeeded')
        except RuntimeError as error: assert error.args[0][0] == 'unavailable'
        assert requests[count:] == ['/eapi/v3/song/detail']
        count = len(requests)
        try: call('video', {'id': 'program:7:8'}); raise AssertionError('Podcast succeeded')
        except RuntimeError as error: assert error.args[0][0] == 'unavailable'
        assert len(requests) == count
        assert call('video', {'id': 'mv:5'})['url'] == movie['url']
        print('PASS', platform, 'native QuickJS: universal ZIP/song MV/original audio/no MV/podcast/distinct MV ID')
    finally:
        lib.mbjs_destroy(pointer)


with tempfile.TemporaryDirectory(prefix='netease-mv-runtime-') as directory:
    for platform, host in [('ios', args.ios), ('android', args.android)]:
        verify(platform, host, Path(directory))
