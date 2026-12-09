from rest_framework import status


class Open511Error(Exception):
    '''
    An error returned in the Open511 error format:
    {"error": "<message>", "error_code": <code>}
    '''

    def __init__(self, message, error_code, http_status=status.HTTP_400_BAD_REQUEST):
        super().__init__(message)
        self.message = message
        self.error_code = error_code
        self.http_status = http_status

    def as_data(self):
        return {'error': self.message, 'error_code': self.error_code}
