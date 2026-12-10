from .constants import BASE_PATH


def is_open511_path(path):
    return path == BASE_PATH or path.startswith(f'{BASE_PATH}/')


class IgnoreCookiesMiddleware:
    '''
    The Open511 API is public and caches share its responses, so it ignores
    the browser's cookies. Without this, a malformed csrftoken or sessionid
    cookie made Django set or delete a cookie in a response marked public.

    It must come before SessionMiddleware and CsrfViewMiddleware.
    '''

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if not is_open511_path(request.path_info):
            return self.get_response(request)

        request.META.pop('HTTP_COOKIE', None)
        response = self.get_response(request)

        # Nothing should set a cookie now, but if anything does, keep that
        # response out of shared caches
        if response.cookies:
            response['Cache-Control'] = 'private, no-store'
        return response
