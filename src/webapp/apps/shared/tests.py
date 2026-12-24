from django.template import Context, Template
from django.test import RequestFactory, SimpleTestCase, override_settings


@override_settings(ALLOWED_HOSTS=['*'])
class EnvironmentNameTest(SimpleTestCase):
    def name(self, host):
        request = RequestFactory().get('/', headers={'host': host})
        template = Template('{% load environment %}{% environment_name %}')
        return template.render(Context({'request': request}))

    @override_settings(ENVIRONMENT='dev')
    def test_local_hosts_are_local_whatever_the_setting(self):
        for host in ('localhost', 'localhost:8000', 'pr1.localhost:8007', '127.0.0.1:8000'):
            self.assertEqual(self.name(host), 'local')

    def test_deployed_hosts_use_the_setting(self):
        for environment in ('dev', 'test', 'uat'):
            with override_settings(ENVIRONMENT=environment):
                self.assertEqual(self.name('ride.example.com'), environment)
                self.assertEqual(self.name('localhost.example.com'), environment)

    def test_production_and_unset_have_no_name(self):
        for environment in ('prod', ''):
            with override_settings(ENVIRONMENT=environment):
                self.assertEqual(self.name('ride.example.com'), '')
