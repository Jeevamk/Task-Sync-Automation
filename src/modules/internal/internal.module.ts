import { Module } from "@nestjs/common";
import { InternalController } from "./internal.controller";
import { SummaryService } from "./summary.service";

@Module({
  controllers: [InternalController],
  providers: [SummaryService],
})
export class InternalModule {}
