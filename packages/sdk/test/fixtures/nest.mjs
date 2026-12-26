import 'reflect-metadata';
import { Controller, Module, Post } from '@nestjs/common';
import { NestFactory, RouterModule } from '@nestjs/core';

// Decorators, written the way TypeScript compiles them.
class Auth {
  login() {
    return 'in';
  }
}
Post('login')(Auth.prototype, 'login', Object.getOwnPropertyDescriptor(Auth.prototype, 'login'));
Controller('auth')(Auth);
class AuthModule {}
Module({ controllers: [Auth] })(AuthModule);
class AppModule {
  configure(consumer) {
    consumer.apply((_request, _response, next) => next()).forRoutes('auth');
  }
}
Module({ imports: [AuthModule, RouterModule.register([{ module: AuthModule, path: 'users' }])] })(
  AppModule,
);
const app = await NestFactory.create(AppModule, { logger: false });
app.setGlobalPrefix('v1');
await app.listen(0, '127.0.0.1');
console.log(`ready ${app.getHttpServer().address().port}`);
