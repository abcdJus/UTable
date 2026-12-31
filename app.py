import os

from backend.app import APP_ENV, app, env_flag


if __name__ == '__main__':
    app.run(
        host='127.0.0.1',
        port=int(os.environ.get('PORT', '5000')),
        debug=APP_ENV == 'development' and env_flag('FLASK_DEBUG'),
    )
