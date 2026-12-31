import json
from pathlib import Path

from django.test import SimpleTestCase


class CrossroadsFixtureTest(SimpleTestCase):

    def test_exit_numbers_are_in_names(self):
        path = Path(__file__).parent / 'fixtures' / 'crossroads.json'
        crossroads = [item['fields'] for item in json.loads(path.read_text())]

        exits = sorted(
            (c for c in crossroads
             if c['route'] == 'Highway 5' and c['name'].startswith('Exit ')),
            key=lambda c: c['km_from_start'],
        )

        self.assertEqual([c['name'] for c in exits[:5]], [
            'Exit 183: Othello Rd',
            'Exit 192',
            'Exit 195',
            'Exit 200: Shylock Rd',
            'Exit 202: Portia',
        ])
