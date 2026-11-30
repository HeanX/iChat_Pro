import base64
import hashlib
from pathlib import Path

from django.contrib.staticfiles import finders
from django.test import SimpleTestCase, TestCase, override_settings


class HealthEndpointTests(TestCase):
    def test_liveness_returns_ok(self):
        response = self.client.get('/health/live/')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'status': 'ok'})

    def test_readiness_returns_ok_when_dependencies_reachable(self):
        response = self.client.get('/health/ready/')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'status': 'ok'})

    def test_health_endpoints_reject_post(self):
        self.assertEqual(self.client.post('/health/live/').status_code, 405)
        self.assertEqual(self.client.post('/health/ready/').status_code, 405)


class WebAssetTests(SimpleTestCase):
    @override_settings(DEBUG=False, TAILWIND_CDN=False)
    def test_login_loads_lucide_from_the_site_with_matching_integrity(self):
        asset = 'vendor/lucide/0.462.0/lucide.min.js'
        path = finders.find(asset)
        self.assertIsNotNone(path)
        digest = base64.b64encode(hashlib.sha384(Path(path).read_bytes()).digest()).decode('ascii')

        response = self.client.get('/login/')
        self.assertContains(response, f'/static/{asset}')
        self.assertContains(response, f'integrity="sha384-{digest}"')
        self.assertNotContains(response, 'https://unpkg.com/')
        self.assertNotIn('unpkg.com', response.headers['Content-Security-Policy'])
