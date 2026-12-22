import { generateAssistantReply } from "./ai-assistant.service.js";
import { validateAiAssistantRequest } from "./ai-assistant.validation.js";

export async function chatWithAssistantHandler(req, res, next) {
  try {
    const validatedPayload = validateAiAssistantRequest(req.body ?? {});
    const result = await generateAssistantReply(validatedPayload);

    res.status(200).json({
      success: true,
      message: "Assistant reply generated successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
