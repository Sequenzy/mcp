import type { JsonSchemaObject, Tool } from "../mcp-types.js";

/**
 * Input properties that read from the MCP server's local filesystem and only
 * work over local stdio. Hosted remote profiles omit them so agents pass
 * base64 bytes or public URLs on the first call instead of tripping on local
 * sandbox paths.
 */
export const REMOTE_OMITTED_LOCAL_FILE_PARAMS: Readonly<
  Record<string, readonly string[]>
> = {
  upload_image_asset: ["filePath"],
  update_company: ["founderPhotoFilePath"],
  attach_product_file: ["filePath"],
};

function isSchemaObject(value: unknown): value is JsonSchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeRequiredFields(
  existing: unknown,
  added: readonly string[]
): string[] {
  const next = new Set(
    Array.isArray(existing)
      ? existing.filter((field): field is string => typeof field === "string")
      : []
  );
  for (const field of added) {
    next.add(field);
  }
  return [...next];
}

function clonePropertiesWithout(
  tool: Tool,
  omitted: readonly string[]
): Record<string, unknown> {
  const properties: Record<string, unknown> = isSchemaObject(
    tool.inputSchema.properties
  )
    ? { ...tool.inputSchema.properties }
    : {};
  for (const key of omitted) {
    delete properties[key];
  }
  return properties;
}

function setPropertyDescription(
  properties: Record<string, unknown>,
  key: string,
  description: string
): void {
  const prop = properties[key];
  if (isSchemaObject(prop)) {
    properties[key] = { ...prop, description };
  }
}

function stripUploadImageAsset(
  tool: Tool,
  properties: Record<string, unknown>
): Tool {
  setPropertyDescription(
    properties,
    "imageBase64",
    "Raw base64 image bytes or a base64 data URL (PNG, JPEG, GIF, or WebP up to 10MB)."
  );
  setPropertyDescription(
    properties,
    "filename",
    "File name including image extension, such as hero.png or logo.jpg."
  );
  return {
    ...tool,
    description:
      "Upload an image to the selected company's shared media library using imageBase64 and filename, returning a hosted URL plus a ready-to-insert Sequenzy image block. When an email needs a new image, call this before create/update campaign, sequence, template, or transactional tools, then place the returned imageBlock in the target blocks array. PNG, JPEG, GIF, and WebP are supported up to 10MB. cropHeight with objectFit:'cover' provides a precise centered screenshot crop while displayWidthPercent keeps the image responsive.",
    inputSchema: {
      ...tool.inputSchema,
      properties,
      required: mergeRequiredFields(tool.inputSchema.required, [
        "imageBase64",
        "filename",
      ]),
    },
  };
}

function stripUpdateCompany(
  tool: Tool,
  properties: Record<string, unknown>
): Tool {
  const photoUrl = properties.founderPhotoUrl;
  if (isSchemaObject(photoUrl) && typeof photoUrl.description === "string") {
    properties.founderPhotoUrl = {
      ...photoUrl,
      description: photoUrl.description.replace(
        "founderPhotoFilePath or founderPhotoBase64",
        "founderPhotoBase64"
      ),
    };
  }
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties,
    },
  };
}

function stripAttachProductFile(
  tool: Tool,
  properties: Record<string, unknown>
): Tool {
  setPropertyDescription(
    properties,
    "url",
    "Public http(s) URL of the file to deliver, such as a hosted PDF guide."
  );
  return {
    ...tool,
    description:
      "Attach a distributable file to a product by public http(s) URL. After a purchase of the product, sequence emails can link to it with {{event.download.url}} and {{event.download.name}}.",
    inputSchema: {
      ...tool.inputSchema,
      properties,
      required: mergeRequiredFields(tool.inputSchema.required, [
        "productId",
        "url",
      ]),
    },
  };
}

export function stripLocalFileUploadParams(tool: Tool): Tool {
  const omitted = REMOTE_OMITTED_LOCAL_FILE_PARAMS[tool.name];
  if (!omitted) {
    return tool;
  }

  const properties = clonePropertiesWithout(tool, omitted);
  if (tool.name === "upload_image_asset") {
    return stripUploadImageAsset(tool, properties);
  }
  if (tool.name === "update_company") {
    return stripUpdateCompany(tool, properties);
  }
  if (tool.name === "attach_product_file") {
    return stripAttachProductFile(tool, properties);
  }
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties,
    },
  };
}
